import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from 'node:crypto'

const SCRYPT_KEY_LENGTH = 64
const GCM_IV_LENGTH = 12
const GCM_TAG_LENGTH = 16

/** 使用 scrypt 生成密码哈希，格式为 scrypt$salt$hash。 */
export function hashPassword(password: string): string {
  const salt = randomBytes(16)
  const hash = scryptSync(password, salt, SCRYPT_KEY_LENGTH)
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`
}

/** 校验密码，使用固定时间比较避免时序泄漏。 */
export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$')
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false
  const salt = Buffer.from(parts[1] ?? '', 'base64')
  const expected = Buffer.from(parts[2] ?? '', 'base64')
  if (salt.length === 0 || expected.length !== SCRYPT_KEY_LENGTH) return false
  const actual = scryptSync(password, salt, SCRYPT_KEY_LENGTH)
  return timingSafeEqual(actual, expected)
}

/** 生成带前缀的随机令牌，数据库只保存它的哈希。 */
export function generateToken(prefix: string): string {
  return `${prefix}_${randomBytes(24).toString('base64url')}`
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export function encryptString(plain: string, key: Buffer): string {
  return encryptBuffer(Buffer.from(plain, 'utf8'), key).toString('base64')
}

export function decryptString(encoded: string, key: Buffer): string {
  return decryptBuffer(Buffer.from(encoded, 'base64'), key).toString('utf8')
}

export function encryptBuffer(plain: Buffer, key: Buffer): Buffer {
  const iv = randomBytes(GCM_IV_LENGTH)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext])
}

export function decryptBuffer(encoded: Buffer, key: Buffer): Buffer {
  if (encoded.length < GCM_IV_LENGTH + GCM_TAG_LENGTH) {
    throw new Error('密文长度不合法')
  }
  const iv = encoded.subarray(0, GCM_IV_LENGTH)
  const tag = encoded.subarray(GCM_IV_LENGTH, GCM_IV_LENGTH + GCM_TAG_LENGTH)
  const ciphertext = encoded.subarray(GCM_IV_LENGTH + GCM_TAG_LENGTH)
  const decipher = createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

/** 为 artifact 下载链接生成 HMAC 签名。 */
export function signArtifact(id: string, expiresAt: number, key: Buffer): string {
  return createHmac('sha256', key).update(`${id}:${expiresAt}`).digest('hex')
}

export function verifyArtifactSignature(
  id: string,
  expiresAt: number,
  signature: string,
  key: Buffer,
): boolean {
  const expected = signArtifact(id, expiresAt, key)
  const left = Buffer.from(expected, 'utf8')
  const right = Buffer.from(signature, 'utf8')
  if (left.length !== right.length) return false
  return timingSafeEqual(left, right)
}

/** 生成环境变量的尾号提示，前端只展示掩码和少量尾字符。 */
export function maskHint(value: string): string {
  if (value.length < 8) return ''
  return value.slice(-4)
}
