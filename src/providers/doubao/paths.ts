// 豆包 provider 的落点推导。
//
// 这里只做两件事：把 providerLayout() 的结果摊平成豆包用得上的几个路径，以及
// 定位豆包桌面端自己留下的数据（cookie 库、本地技能目录）。
//
// 纪律：本文件是纯函数，不 mkdir、不 stat、不读文件。谁要写盘谁自己 ensureDir，
// 这样「路径算错」和「目录建错」能在排查时分开。

import path from 'node:path'

import { expandHome, resolveDshHome } from '../../core/util.js'
import { providerLayout } from '../../provider/paths.js'

export const PROVIDER_ID = 'doubao'

export interface DoubaoPathsOptions {
  bazaarDir?: string
  userDataDir?: string
  profileName?: string
}

export interface DoubaoPaths {
  providerId: string
  root: string
  accounts: string
  vault: string
  cache: string
  connectorsFile: string
  sessionFile: string
  userDataDir: string
  profileDir: string
  cookiesDb: string
  localSkillsDir: string
}

/** 豆包桌面端默认安装数据目录（Windows）。可用 DOUBAO_USER_DATA 覆盖。 */
export function defaultUserDataDir(): string {
  const override = process.env.DOUBAO_USER_DATA
  if (typeof override === 'string' && override.trim() !== '') return expandHome(override.trim())
  const localAppData = process.env.LOCALAPPDATA
  if (typeof localAppData === 'string' && localAppData.trim() !== '') {
    return path.join(localAppData, 'Doubao', 'User Data')
  }
  return path.join(resolveDshHome(), '..', 'Doubao', 'User Data')
}

/**
 * 推导豆包 provider 的全部落点。
 */
export function doubaoPaths(options: DoubaoPathsOptions = {}): DoubaoPaths {
  const bazaarDir =
    typeof options.bazaarDir === 'string' && options.bazaarDir.trim() !== ''
      ? expandHome(options.bazaarDir.trim())
      : path.join(resolveDshHome(), 'bazaar')
  const layout = providerLayout(bazaarDir, PROVIDER_ID)
  if (layout.ok !== true) {
    // providerLayout 只在 bazaarDir 不是字符串时失败；上面已经保证是字符串，
    // 走到这里说明调用方传了奇怪的东西，直接抛出比返回半成品路径更好排查。
    throw new Error('无法推导豆包 provider 目录：' + (layout.message ?? 'unknown'))
  }
  const userDataDir =
    typeof options.userDataDir === 'string' && options.userDataDir.trim() !== ''
      ? expandHome(options.userDataDir.trim())
      : defaultUserDataDir()
  const profileName =
    typeof options.profileName === 'string' && options.profileName.trim() !== ''
      ? options.profileName.trim()
      : 'Default'
  const profileDir = path.join(userDataDir, profileName)

  return {
    providerId: PROVIDER_ID,
    root: layout.root,
    accounts: layout.accounts,
    vault: layout.vault,
    cache: layout.cache,
    connectorsFile: layout.connectorsFile,
    sessionFile: path.join(layout.vault, 'session.json'),
    userDataDir,
    profileDir,
    cookiesDb: path.join(profileDir, 'Network', 'Cookies'),
    localSkillsDir: path.join(profileDir, '.doubao', 'agent_mode', 'workspace', '.skills'),
  }
}
