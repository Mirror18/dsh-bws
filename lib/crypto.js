// 值加密：scrypt 派生 32 字节密钥，AES-256-GCM 加密。
// 口令永不落盘；盐与 KDF 参数公开（随仓库同步），密钥每次解锁时从口令重算。
//
// 密文版本：
//   v1：历史上没有 AAD 的格式，只用于解密旧库；解密成功后可懒迁移到 v2。
//   v2：GCM AAD 绑定「键名 + 分组 + revision」，防止把密文在条目之间搬运/改名/改版本。
import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, scryptSync } from 'node:crypto'

export const KDF_DEFAULTS = { N: 32768, r: 8, p: 1 }

const KEY_LEN = 32
const NONCE_LEN = 12
const TAG_LEN = 16
const BLOB_VERSION_LEGACY = 1
const BLOB_VERSION_AAD = 2

export function deriveKey (passphrase, salt, params = KDF_DEFAULTS) {
  if (typeof passphrase !== 'string' || passphrase.length === 0) throw new Error('口令不能为空')
  const p = {
    N: params.N ?? KDF_DEFAULTS.N,
    r: params.r ?? KDF_DEFAULTS.r,
    p: params.p ?? KDF_DEFAULTS.p
  }
  return scryptSync(Buffer.from(passphrase, 'utf8'), Buffer.from(salt), KEY_LEN, {
    N: p.N,
    r: p.r,
    p: p.p,
    maxmem: 512 * 1024 * 1024
  })
}

export function newSalt () {
  return randomBytes(16)
}

export function newDataKey () {
  return randomBytes(KEY_LEN)
}

/**
 * 用主密钥派生子密钥（清单 HMAC、未来按用途分密钥）。
 * 同一个主密钥 + 不同 info 得到互不相关的 32 字节。
 */
export function deriveSubkey (key, info) {
  return Buffer.from(hkdfSync('sha256', Buffer.from(key), Buffer.alloc(0), Buffer.from(String(info)), KEY_LEN))
}

export function hmacHex (key, text) {
  return createHmac('sha256', Buffer.from(key)).update(String(text), 'utf8').digest('hex')
}

export function sha256Hex (data) {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * 加密。aad 为 null/undefined 时写 v1（仅用于兼容旧调用）；
 * 所有新的金库数据必须传 aad，写入 v2。
 */
function plaintextBytes (plaintext) {
  return Buffer.isBuffer(plaintext) ? plaintext : Buffer.from(String(plaintext), 'utf8')
}

export function seal (key, plaintext, aad) {
  const nonce = randomBytes(NONCE_LEN)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  if (aad !== undefined && aad !== null) cipher.setAAD(Buffer.from(String(aad), 'utf8'))
  const ct = Buffer.concat([cipher.update(plaintextBytes(plaintext)), cipher.final()])
  const tag = cipher.getAuthTag()
  const version = aad === undefined || aad === null ? BLOB_VERSION_LEGACY : BLOB_VERSION_AAD
  return Buffer.concat([Buffer.from([version]), nonce, tag, ct])
}

/**
 * 解密为字节（密钥包裹等二进制场景用）。v1 忽略 aad；v2 必须提供与加密时相同的 aad。
 */
export function openRaw (key, blob, aad) {
  const buf = Buffer.from(blob)
  if (buf.length < 1 + NONCE_LEN + TAG_LEN) throw new Error('密文长度不足')
  const version = buf[0]
  if (version !== BLOB_VERSION_LEGACY && version !== BLOB_VERSION_AAD) {
    throw new Error(`不支持的密文版本 ${version}`)
  }
  if (version === BLOB_VERSION_AAD && (aad === undefined || aad === null)) {
    throw new Error('密文要求 AAD 上下文')
  }
  const nonce = buf.subarray(1, 1 + NONCE_LEN)
  const tag = buf.subarray(1 + NONCE_LEN, 1 + NONCE_LEN + TAG_LEN)
  const ct = buf.subarray(1 + NONCE_LEN + TAG_LEN)
  const decipher = createDecipheriv('aes-256-gcm', key, nonce)
  decipher.setAuthTag(tag)
  if (version === BLOB_VERSION_AAD) decipher.setAAD(Buffer.from(String(aad), 'utf8'))
  return Buffer.concat([decipher.update(ct), decipher.final()])
}

/**
 * 解密为 UTF-8 文本（凭证值、验证锚等文本场景用）。
 */
export function open (key, blob, aad) {
  return openRaw(key, blob, aad).toString('utf8')
}

export function blobVersion (blob) {
  const buf = Buffer.from(blob)
  return buf.length > 0 ? buf[0] : 0
}

export function isLegacyBlob (blob) {
  return blobVersion(blob) === BLOB_VERSION_LEGACY
}

export function canDecrypt (key, blob, aad) {
  try {
    open(key, blob, aad)
    return true
  } catch {
    return false
  }
}
