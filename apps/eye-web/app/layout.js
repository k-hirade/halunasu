import "./globals.css";
import { headers } from "next/headers";
import { FlashToast } from "../components/flash-toast";
import { AuthGate, PlatformAuthProvider } from "../components/platform-auth";
import { PopoverAutoPlacement } from "../components/popover-placement";
import { SiteNav } from "../components/site-nav";
import { BRAND_DESCRIPTION, BRAND_LOGIN, BRAND_NAME, BRAND_TITLE, PAGE_TITLE_TEMPLATE, PRODUCT_NAME } from "../lib/brand";
import { eyeRuntimeConfigFromEnv } from "../lib/runtime-config";
import { TEXT_SIZE_BOOT_SCRIPT } from "../lib/display-prefs";
import { THEME_BOOT_SCRIPT } from "../lib/theme";

// タブの名前は画面ごと（各 page.js の metadata.title →「受付｜ハルナス」）。共有の画面に出るので患者名は入れない
export const metadata = {
  title: { default: BRAND_TITLE, template: PAGE_TITLE_TEMPLATE },
  description: BRAND_DESCRIPTION,
  icons: {
    icon: "/brand/harunas-mark.png",
    apple: "/brand/harunas-mark.png"
  }
};

export default async function RootLayout({ children }) {
  const runtimeConfig = eyeRuntimeConfigFromEnv();
  const nonce = (await headers()).get("x-nonce") || "";
  return (
    <html lang="ja" suppressHydrationWarning>
      <head>
        {/* ブラウザは nonce 属性を DOM から隠すため、照合の警告を抑える */}
        <script
          id="halunasu-eye-runtime-config"
          nonce={nonce}
          suppressHydrationWarning
          dangerouslySetInnerHTML={{
            __html: `window.__HALUNASU_EYE_CONFIG__ = ${JSON.stringify(runtimeConfig)};`
          }}
        />
        <script id="halunasu-eye-theme" nonce={nonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
        {/* 文字の大きさ（表示の設定）も最初の描画より前に当てる。利用者が分かる前なので、この端末で最後に使った値 */}
        <script id="halunasu-eye-text-size" nonce={nonce} suppressHydrationWarning dangerouslySetInnerHTML={{ __html: TEXT_SIZE_BOOT_SCRIPT }} />
      </head>
      <body>
        {/* 「…」メニューなどのポップオーバーを、画面やスクロール枠の端で切れない位置に開く */}
        <PopoverAutoPlacement />
        <PlatformAuthProvider
          platformBaseUrl={runtimeConfig.platformBaseUrl}
          brand={{ name: BRAND_NAME, product: PRODUCT_NAME, login: BRAND_LOGIN }}
        >
          <AuthGate>
            <SiteNav />
            {children}
            {/* 数秒で消える成功の通知（画面を移っても出し続ける） */}
            <FlashToast />
          </AuthGate>
        </PlatformAuthProvider>
      </body>
    </html>
  );
}
