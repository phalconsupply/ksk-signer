// Native messaging host cho extension KSK Signer.
//
// Đọc chứng thư số trong kho "Personal" của Windows (CurrentUser\My) và ký hash SHA-256.
// Driver/middleware của Viettel-CA, VNPT-CA, BKAV... đều đăng ký chứng thư trên USB Token vào kho này,
// nên một host dùng được cho mọi nhà cung cấp. PIN do driver của token tự hỏi (hoặc truyền vào nếu cần).
//
// Giao thức Chrome native messaging: mỗi thông điệp = 4 byte độ dài (little-endian) + JSON UTF-8.
// Lệnh:
//   { id, cmd: "hello" }
//   { id, cmd: "listCerts" }
//   { id, cmd: "signHash", thumbprint, hash: base64(32 byte), pin?: string }
//   { id, cmd: "forgetKeys" }
// Trả lời: { id, ok: true, ... } hoặc { id, ok: false, code, error }.

using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Web.Script.Serialization;

namespace KskSigner.Host
{
    internal static class Program
    {
        private const string Version = "0.1.1";
        private static readonly string LogPath = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "KskSigner", "host.log");
        private const int MaxMessageBytes = 4 * 1024 * 1024;

        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };

        // Giữ đối tượng khoá theo thumbprint trong suốt phiên: driver token thường chỉ hỏi PIN một lần cho mỗi handle.
        private static readonly Dictionary<string, AsymmetricAlgorithm> KeyCache = new Dictionary<string, AsymmetricAlgorithm>(StringComparer.OrdinalIgnoreCase);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        // Nhật ký vận hành: lệnh, thời gian, kết quả. Không ghi PIN, hash hay chữ ký.
        private static void Log(string line)
        {
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(LogPath));
                var info = new FileInfo(LogPath);
                if (info.Exists && info.Length > 1024 * 1024) File.Copy(LogPath, LogPath + ".1", true);
                if (info.Exists && info.Length > 1024 * 1024) File.Delete(LogPath);
                File.AppendAllText(LogPath, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff") + "  " + line + Environment.NewLine, Encoding.UTF8);
            }
            catch
            {
                // Không để lỗi ghi log làm hỏng việc ký.
            }
        }

        private static string Short(string thumbprint) =>
            string.IsNullOrEmpty(thumbprint) ? "-" : "..." + thumbprint.Substring(Math.Max(0, thumbprint.Length - 8));

        [STAThread]
        private static int Main()
        {
            Log($"Khởi động v{Version}, pid {System.Diagnostics.Process.GetCurrentProcess().Id}");
            var stdin = Console.OpenStandardInput();
            var stdout = Console.OpenStandardOutput();
            while (true)
            {
                Dictionary<string, object> request;
                try
                {
                    request = ReadMessage(stdin);
                }
                catch (Exception e)
                {
                    WriteMessage(stdout, Fail("BAD_MESSAGE", e.Message));
                    return 1;
                }
                if (request == null)
                {
                    Log("Trình duyệt đóng kết nối, thoát.");
                    return 0;
                }

                var cmd = Str(request, "cmd");
                var started = DateTime.UtcNow;
                if (cmd != "getLog") Log($"-> {cmd} {(cmd == "signHash" ? Short(Str(request, "thumbprint")) + (string.IsNullOrEmpty(Str(request, "pin")) ? " (PIN do driver hỏi)" : " (có PIN)") : "")}");
                Dictionary<string, object> response;
                try
                {
                    response = Handle(request);
                }
                catch (HostException e)
                {
                    response = Fail(e.Code, e.Message);
                }
                catch (CryptographicException e)
                {
                    response = FromCryptoError(e);
                }
                catch (Exception e)
                {
                    response = Fail("ERROR", e.Message);
                }
                object id;
                if (request.TryGetValue("id", out id)) response["id"] = id;
                if (cmd != "getLog")
                {
                    var ms = (int)(DateTime.UtcNow - started).TotalMilliseconds;
                    object ok, code, error;
                    response.TryGetValue("ok", out ok);
                    response.TryGetValue("code", out code);
                    response.TryGetValue("error", out error);
                    Log(true.Equals(ok) ? $"<- {cmd} ok ({ms} ms)" : $"<- {cmd} LỖI {code}: {error} ({ms} ms)");
                }
                WriteMessage(stdout, response);
            }
        }

        // ------------------------------------------------------------ giao thức

        private static Dictionary<string, object> ReadMessage(Stream input)
        {
            var header = ReadExactly(input, 4);
            if (header == null) return null;
            var length = BitConverter.ToInt32(header, 0);
            if (length <= 0 || length > MaxMessageBytes) throw new InvalidDataException("Độ dài thông điệp không hợp lệ.");
            var body = ReadExactly(input, length);
            if (body == null) return null;
            return Json.Deserialize<Dictionary<string, object>>(Encoding.UTF8.GetString(body));
        }

        private static byte[] ReadExactly(Stream input, int count)
        {
            var buffer = new byte[count];
            var read = 0;
            while (read < count)
            {
                var n = input.Read(buffer, read, count - read);
                if (n == 0) return null;
                read += n;
            }
            return buffer;
        }

        private static void WriteMessage(Stream output, Dictionary<string, object> message)
        {
            var body = Encoding.UTF8.GetBytes(Json.Serialize(message));
            output.Write(BitConverter.GetBytes(body.Length), 0, 4);
            output.Write(body, 0, body.Length);
            output.Flush();
        }

        private static Dictionary<string, object> Ok() => new Dictionary<string, object> { ["ok"] = true };

        private static Dictionary<string, object> Fail(string code, string error) =>
            new Dictionary<string, object> { ["ok"] = false, ["code"] = code, ["error"] = error };

        private sealed class HostException : Exception
        {
            public HostException(string code, string message) : base(message) { Code = code; }
            public string Code { get; }
        }

        private static string Str(Dictionary<string, object> req, string key)
        {
            object v;
            return req.TryGetValue(key, out v) && v != null ? Convert.ToString(v) : null;
        }

        // ------------------------------------------------------------ lệnh

        private static Dictionary<string, object> Handle(Dictionary<string, object> req)
        {
            switch (Str(req, "cmd"))
            {
                case "hello":
                    var hello = Ok();
                    hello["version"] = Version;
                    hello["os"] = Environment.OSVersion.VersionString;
                    return hello;
                case "listCerts":
                    var list = Ok();
                    list["certs"] = ListCertificates();
                    return list;
                case "signHash":
                    return SignHash(Str(req, "thumbprint"), Str(req, "hash"), Str(req, "pin"));
                case "forgetKeys":
                    ForgetKeys();
                    return Ok();
                case "getLog":
                    var log = Ok();
                    log["path"] = LogPath;
                    log["lines"] = ReadLogTail(400);
                    return log;
                default:
                    throw new HostException("UNKNOWN_COMMAND", "Lệnh không hỗ trợ.");
            }
        }

        private static List<object> ListCertificates()
        {
            var result = new List<object>();
            using (var store = new X509Store(StoreName.My, StoreLocation.CurrentUser))
            {
                store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
                foreach (var cert in store.Certificates)
                {
                    // Chứng thư ký số do CA cấp: có khoá riêng, không tự ký, cho phép ký số.
                    if (!cert.HasPrivateKey) continue;
                    if (cert.SubjectName.RawData.SequenceEqual(cert.IssuerName.RawData)) continue;
                    var usage = cert.Extensions.OfType<X509KeyUsageExtension>().FirstOrDefault();
                    if (usage != null && (usage.KeyUsages & (X509KeyUsageFlags.DigitalSignature | X509KeyUsageFlags.NonRepudiation)) == 0) continue;

                    result.Add(new Dictionary<string, object>
                    {
                        ["thumbprint"] = cert.Thumbprint,
                        ["subject"] = cert.Subject,
                        ["issuer"] = cert.Issuer,
                        ["serialNumber"] = cert.SerialNumber,
                        ["notBefore"] = cert.NotBefore.ToUniversalTime().ToString("o"),
                        ["notAfter"] = cert.NotAfter.ToUniversalTime().ToString("o"),
                        ["keyAlgorithm"] = cert.PublicKey.Oid.Value == "1.2.840.10045.2.1" ? "ECDSA" : "RSA",
                        ["der"] = Convert.ToBase64String(cert.RawData),
                        ["chain"] = IntermediateCertificates(cert),
                    });
                }
            }
            return result;
        }

        // Chứng thư trung gian (không gồm chứng thư người ký và CA gốc) để nhúng vào CMS.
        private static List<object> IntermediateCertificates(X509Certificate2 cert)
        {
            var list = new List<object>();
            using (var chain = new X509Chain())
            {
                chain.ChainPolicy.RevocationMode = X509RevocationMode.NoCheck;
                chain.ChainPolicy.VerificationFlags = X509VerificationFlags.AllFlags;
                chain.Build(cert);
                foreach (var element in chain.ChainElements)
                {
                    var c = element.Certificate;
                    if (c.Thumbprint == cert.Thumbprint) continue;
                    if (c.SubjectName.RawData.SequenceEqual(c.IssuerName.RawData)) continue;
                    list.Add(Convert.ToBase64String(c.RawData));
                }
            }
            return list;
        }

        private static X509Certificate2 FindCertificate(string thumbprint)
        {
            if (string.IsNullOrWhiteSpace(thumbprint)) throw new HostException("BAD_REQUEST", "Thiếu thumbprint chứng thư.");
            using (var store = new X509Store(StoreName.My, StoreLocation.CurrentUser))
            {
                store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
                var found = store.Certificates.Find(X509FindType.FindByThumbprint, thumbprint.Trim(), false);
                if (found.Count == 0) throw new HostException("CERT_NOT_FOUND", "Không tìm thấy chứng thư. Hãy kiểm tra USB Token đã cắm chưa.");
                return found[0];
            }
        }

        private static Dictionary<string, object> SignHash(string thumbprint, string hashBase64, string pin)
        {
            byte[] hash;
            try
            {
                hash = Convert.FromBase64String(hashBase64 ?? "");
            }
            catch (FormatException)
            {
                throw new HostException("BAD_REQUEST", "Hash không phải base64.");
            }
            if (hash.Length != 32) throw new HostException("BAD_REQUEST", "Hash phải là SHA-256 (32 byte).");

            var key = GetKey(thumbprint, pin);
            byte[] signature;
            string algorithm;
            try
            {
                var rsa = key as RSA;
                Log("   Đang ký (driver có thể hiện hộp thoại PIN)...");
                if (rsa != null)
                {
                    signature = rsa.SignHash(hash, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
                    algorithm = "RSA";
                }
                else
                {
                    signature = ((ECDsa)key).SignHash(hash);
                    algorithm = "ECDSA";
                }
            }
            catch
            {
                // Handle khoá có thể đã hỏng (rút token, sai PIN): bỏ khỏi cache để lần sau mở lại.
                Evict(thumbprint);
                throw;
            }

            var res = Ok();
            res["signature"] = Convert.ToBase64String(signature);
            res["keyAlgorithm"] = algorithm;
            return res;
        }

        private static AsymmetricAlgorithm GetKey(string thumbprint, string pin)
        {
            AsymmetricAlgorithm cached;
            if (string.IsNullOrEmpty(pin) && KeyCache.TryGetValue(thumbprint, out cached)) return cached;

            var cert = FindCertificate(thumbprint);
            Log($"   Mở khoá riêng {Short(thumbprint)} ({cert.GetNameInfo(X509NameType.SimpleName, false)})");
            AsymmetricAlgorithm key = (AsymmetricAlgorithm)cert.GetRSAPrivateKey() ?? cert.GetECDsaPrivateKey();
            if (key == null) throw new HostException("KEY_NOT_FOUND", "Chứng thư không có khoá riêng truy cập được.");

            var hwnd = GetForegroundWindow();
            var cngKey = (key as RSACng)?.Key ?? (key as ECDsaCng)?.Key;
            if (cngKey != null)
            {
                // Hộp thoại PIN hiện trên cửa sổ trình duyệt thay vì bị che phía sau.
                TrySetProperty(cngKey, "HWND Handle", BitConverter.GetBytes(hwnd.ToInt64()));
                if (!string.IsNullOrEmpty(pin)) TrySetProperty(cngKey, "SmartCardPin", Encoding.Unicode.GetBytes(pin + "\0"));
            }
            else if (key is RSACryptoServiceProvider csp)
            {
                // CSP cũ: mở lại container với PIN và cửa sổ cha.
                var info = csp.CspKeyContainerInfo;
                var parameters = new CspParameters(info.ProviderType, info.ProviderName, info.KeyContainerName)
                {
                    KeyNumber = (int)info.KeyNumber,
                    Flags = CspProviderFlags.UseExistingKey,
                    ParentWindowHandle = hwnd,
                };
                if (!string.IsNullOrEmpty(pin)) parameters.KeyPassword = ToSecureString(pin);
                key = new RSACryptoServiceProvider(parameters);
            }

            Log($"   Khoá: {key.GetType().Name}{(cngKey != null ? " / " + cngKey.Provider.Provider : "")}");
            Evict(thumbprint);
            KeyCache[thumbprint] = key;
            return key;
        }

        private static List<object> ReadLogTail(int count)
        {
            try
            {
                if (!File.Exists(LogPath)) return new List<object>();
                using (var fs = new FileStream(LogPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                using (var reader = new StreamReader(fs, Encoding.UTF8))
                {
                    var lines = reader.ReadToEnd().Split(new[] { Environment.NewLine }, StringSplitOptions.RemoveEmptyEntries);
                    return lines.Skip(Math.Max(0, lines.Length - count)).Cast<object>().ToList();
                }
            }
            catch (Exception e)
            {
                return new List<object> { "Không đọc được log: " + e.Message };
            }
        }

        private static void TrySetProperty(CngKey key, string name, byte[] value)
        {
            try
            {
                key.SetProperty(new CngProperty(name, value, CngPropertyOptions.None));
            }
            catch (CryptographicException)
            {
                // Provider không hỗ trợ thuộc tính này: để driver tự hỏi PIN.
            }
        }

        private static SecureString ToSecureString(string s)
        {
            var secure = new SecureString();
            foreach (var ch in s) secure.AppendChar(ch);
            secure.MakeReadOnly();
            return secure;
        }

        private static void Evict(string thumbprint)
        {
            AsymmetricAlgorithm old;
            if (thumbprint != null && KeyCache.TryGetValue(thumbprint, out old))
            {
                KeyCache.Remove(thumbprint);
                old.Dispose();
            }
        }

        private static void ForgetKeys()
        {
            foreach (var k in KeyCache.Values) k.Dispose();
            KeyCache.Clear();
        }

        // ------------------------------------------------------------ lỗi token

        private static Dictionary<string, object> FromCryptoError(CryptographicException e)
        {
            switch ((uint)e.HResult)
            {
                case 0x8010006E: // SCARD_W_CANCELLED_BY_USER
                case 0x800704C7: // ERROR_CANCELLED
                    return Fail("CANCELLED", "Đã huỷ nhập PIN.");
                case 0x8010006B: // SCARD_W_WRONG_CHV
                case 0x80090027: // NTE_INVALID_PARAMETER (một số driver báo sai PIN như vậy)
                    return Fail("PIN_INCORRECT", "PIN không đúng. Lưu ý: nhập sai nhiều lần sẽ khoá token.");
                case 0x8010006C: // SCARD_W_CHV_BLOCKED
                    return Fail("PIN_LOCKED", "USB Token đã bị khoá PIN. Liên hệ nhà cung cấp chữ ký số để mở khoá.");
                case 0x80100069: // SCARD_W_REMOVED_CARD
                case 0x8010000C: // SCARD_E_NO_SMARTCARD
                case 0x80090016: // NTE_BAD_KEYSET
                    return Fail("NO_TOKEN", "Không truy cập được USB Token. Hãy kiểm tra token đã cắm.");
                default:
                    return Fail("CRYPTO_ERROR", $"{e.Message} (0x{e.HResult:X8})");
            }
        }
    }
}
