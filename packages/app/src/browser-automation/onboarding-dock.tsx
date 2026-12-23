/**
 * 028 fix wave2 · 右栏 dock 槽内「接入引导卡」接线片段（可从 ai-session-slot 实际渲染测试）。
 *
 * 既有 `SessionDocks`（权限/提问闸门）作为 children 传入，本组件只在其后追加
 * `BrowserOnboardingCard`；不改 `SessionPanel` 的 props/布局。
 */

import type { JSX } from "solid-js"
import { BrowserOnboardingCard, type BrowserOnboardingCardProps } from "./onboarding-card"

export interface BrowserOnboardingDockProps {
  readonly children?: JSX.Element
  readonly browserApi?: BrowserOnboardingCardProps["api"]
  readonly onDownload?: BrowserOnboardingCardProps["onDownload"]
}

export function BrowserOnboardingDock(props: BrowserOnboardingDockProps): JSX.Element {
  return (
    <>
      {props.children}
      <BrowserOnboardingCard api={props.browserApi} onDownload={props.onDownload} />
    </>
  )
}
