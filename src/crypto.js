import CryptoJS from "crypto-js";

const IV_KEY = "wEiphTn!";
const DES_KEY = "123d6cedf626dy54233aa1w6";

export function decryptUiCookie(rawToken = "") {
  const token = String(rawToken || "").trim();
  if (!token) return "";

  if (token.startsWith("eyJ")) {
    try {
      const parsedWords = CryptoJS.enc.Base64.parse(token);
      const decodedStr = parsedWords.toString(CryptoJS.enc.Utf8);
      const parsed = JSON.parse(decodedStr);

      if (parsed && parsed.encrypt_data) {
        const key = CryptoJS.enc.Utf8.parse(DES_KEY);
        const iv = CryptoJS.enc.Utf8.parse(IV_KEY);
        const decrypted = CryptoJS.TripleDES.decrypt(parsed.encrypt_data, key, {
          iv,
          mode: CryptoJS.mode.CBC,
          padding: CryptoJS.pad.Pkcs7,
        });
        const decryptedText = decrypted.toString(CryptoJS.enc.Utf8);
        const decryptedJson = JSON.parse(decryptedText);

        if (decryptedJson && decryptedJson.uid) {
          return String(decryptedJson.uid);
        }
      }
    } catch {
      // Fall back to returning the original token if decryption is not needed
    }
  }

  return token;
}

export { CryptoJS };
