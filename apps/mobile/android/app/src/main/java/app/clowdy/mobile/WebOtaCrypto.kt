package app.clowdy.mobile

import com.google.crypto.tink.subtle.Ed25519Verify
import java.util.Base64

/** Public keys are pinned SPKI Ed25519 keys, never platform-provider-dependent keys. */
internal object WebOtaCrypto {
    private val prefix = byteArrayOf(0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00)

    fun publicKey(value: String): ByteArray {
        val normalized = value.trim().replace("\\n", "\n")
        val pem = if (normalized.startsWith("-----BEGIN PUBLIC KEY-----")) normalized
            else String(Base64.getDecoder().decode(normalized), Charsets.UTF_8).trim()
        val match = Regex("-----BEGIN PUBLIC KEY-----\\s+([A-Za-z0-9+/=\\s]+)\\s*-----END PUBLIC KEY-----")
            .matchEntire(pem) ?: error("Invalid OTA public key PEM")
        val der = Base64.getDecoder().decode(match.groupValues[1].replace(Regex("\\s"), ""))
        require(der.size == 44 && der.copyOfRange(0, 12).contentEquals(prefix)) { "Expected an Ed25519 SPKI public key" }
        return der.copyOfRange(12, 44)
    }

    fun verify(body: String, signature: String, key: String) {
        val bytes = Base64.getDecoder().decode(signature)
        require(bytes.size == 64) { "Invalid OTA signature length" }
        Ed25519Verify(publicKey(key)).verify(bytes, body.toByteArray(Charsets.UTF_8))
    }
}
