import baseCss from './base.css'
import popoverCss from './popover.css'
import sessionPanelCss from './session-panel.css'
import settingsCss from './settings.css'
import { STYLE_ID } from '../core/constants.ts'

export const CSS = [baseCss, popoverCss, sessionPanelCss, settingsCss].join('\n')

export function installStyles(): void {
  if (typeof document === 'undefined' || document === null) return
  if (document.getElementById(STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = CSS
  const host = document.head !== null && document.head !== undefined ? document.head : document.body
  if (host !== null && host !== undefined) host.appendChild(style)
}
