/**
 * src/core/secret-seal.ts 的离线与实机（Windows DPAPI）单测：
 * 验证 AES-256-GCM 静态加密、防篡改认证标签、主密钥完整性保护与零明文落盘。
 */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { test } from 'node:test'
import {
  clearMasterKeyCache,
  ensureMasterKey,
  isSealedEnvelope,
  sealJson,
  unsealJson,
  type DpapiTransform,
} from '../dist/core/secret-seal.js'
import { tempDir } from './temp.ts'

test('sealJson / unsealJson 使用 AES-256-GCM 加解密且信封不含明文', async () => {
  const dir = await tempDir('bz-seal-')
  const secret = {
    accessToken: 'tok-super-secret-value',
    refreshToken: 'ref-super-secret-value',
    uid: 'uid-9999',
    nickname: '隐私昵称',
  }
  const envelope = await sealJson(secret, { keyDir: dir, useDpapi: false })
  assert.equal(isSealedEnvelope(envelope), true)
  assert.equal(envelope.alg, 'aes-256-gcm')

  // 反向控制：序列化后的密文信封不得包含任何明文凭据或用户 PII
  const serialized = JSON.stringify(envelope)
  assert.equal(serialized.includes('tok-super-secret-value'), false)
  assert.equal(serialized.includes('ref-super-secret-value'), false)
  assert.equal(serialized.includes('uid-9999'), false)
  assert.equal(serialized.includes('隐私昵称'), false)

  // 清除进程内存缓存后仍可解封，证明依赖磁盘主密钥而非临时内存状态
  clearMasterKeyCache(dir)
  const opened = await unsealJson<typeof secret>(envelope, { keyDir: dir, useDpapi: false })
  assert.deepEqual(opened, secret)
})

test('反向控制：密文或认证标签被篡改时 unsealJson 必须抛错拒收', async () => {
  const dir = await tempDir('bz-seal-tamper-')
  const envelope = await sealJson({ token: 'secret-1' }, { keyDir: dir, useDpapi: false })

  const tamperedData = Buffer.from(envelope.data, 'base64')
  tamperedData[0] = (tamperedData[0] ?? 0) ^ 0xff
  await assert.rejects(() =>
    unsealJson(
      { ...envelope, data: tamperedData.toString('base64') },
      { keyDir: dir, useDpapi: false },
    ),
  )

  const tamperedTag = Buffer.from(envelope.tag, 'base64')
  tamperedTag[0] = (tamperedTag[0] ?? 0) ^ 0xff
  await assert.rejects(() =>
    unsealJson(
      { ...envelope, tag: tamperedTag.toString('base64') },
      { keyDir: dir, useDpapi: false },
    ),
  )

  assert.equal(isSealedEnvelope({ v: 1, alg: 'aes-256-gcm' }), false)
  await assert.rejects(() =>
    unsealJson({ accessToken: 'plaintext' }, { keyDir: dir, useDpapi: false }),
  )
})

test('DPAPI 密封流程在损坏主密钥文件时明确抛错，绝不静默覆盖毁掉旧密文', async () => {
  const dir = await tempDir('bz-seal-dpapi-')
  let protects = 0
  const protect: DpapiTransform = async (raw) => {
    protects += 1
    return Buffer.concat([Buffer.from('HDR:'), raw])
  }
  const unprotect: DpapiTransform = async (blob) => {
    if (!blob.subarray(0, 4).equals(Buffer.from('HDR:'))) {
      throw new Error('corrupted dpapi key')
    }
    return blob.subarray(4)
  }

  const envelope = await sealJson(
    { r: 'ref-1' },
    { keyDir: dir, useDpapi: true, protect, unprotect },
  )
  assert.equal(protects, 1)
  const keyPath = path.join(dir, '.vault-key.dpapi')
  assert.equal(existsSync(keyPath), true)
  const keyText = readFileSync(keyPath, 'utf8')
  assert.equal(Buffer.from(keyText.trim(), 'base64').subarray(0, 4).toString('utf8'), 'HDR:')

  clearMasterKeyCache(dir)
  writeFileSync(keyPath, Buffer.from('BAD').toString('base64'), 'utf8')
  await assert.rejects(
    () => unsealJson(envelope, { keyDir: dir, useDpapi: true, protect, unprotect }),
    /corrupted dpapi key/,
  )
  // 旧坏键未被覆盖重置
  assert.equal(readFileSync(keyPath, 'utf8'), Buffer.from('BAD').toString('base64'))
})

if (process.platform === 'win32') {
  test('Windows 实机 DPAPI 默认链路：生成 .vault-key.dpapi 且冷启动清缓存后仍可解封', async () => {
    const dir = await tempDir('bz-seal-win-')
    const key = await ensureMasterKey(dir)
    assert.equal(key.length, 32)
    const keyPath = path.join(dir, '.vault-key.dpapi')
    assert.equal(existsSync(keyPath), true)

    const envelope = await sealJson({ token: 'gho_real_dpapi_test' }, { keyDir: dir })
    clearMasterKeyCache(dir)
    const opened = await unsealJson<{ token: string }>(envelope, { keyDir: dir })
    assert.deepEqual(opened, { token: 'gho_real_dpapi_test' })
  })
}
