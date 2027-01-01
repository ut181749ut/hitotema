// `npx cap add ios` が作った直後の ios/ プロジェクトに、
// ヒトテマ用の設定を上書きするスクリプト(android-setup.mjs の iOS 版)。
//
// GitHub Actions から毎回まっさらな ios/ を生成するので、Mac は要らない。
// 手で直した内容は残らない。変更は必ずこのスクリプトに書くこと。
//
// 使い方: node scripts/ios-setup.mjs <ビルド番号> <表示用バージョン>

import fs from "fs";
import path from "path";
import { execFileSync } from "child_process";

const [, , buildArg, versionArg] = process.argv;
const build = String(Number(buildArg || 1));
const version = versionArg || "1.0.0";
if (!/^\d+(\.\d+){0,2}$/.test(version)) {
  console.error(`バージョンは 1.0.0 の形で指定してください: ${version}`);
  process.exit(1);
}

const ROOT = process.cwd();
const APP = path.join(ROOT, "ios", "App");

function edit(file, pairs) {
  const p = path.join(APP, file);
  let s = fs.readFileSync(p, "utf-8");
  for (const [re, to, label] of pairs) {
    if (s.search(re) < 0) {
      console.error(`置換できません (${label}) : ${file}`);
      process.exit(1);
    }
    s = s.replace(re, to);
  }
  fs.writeFileSync(p, s, "utf-8");
  console.log("ok", file);
}

// ---- 1. バージョンと対応機種(iPhone のみ) ----
edit("App.xcodeproj/project.pbxproj", [
  [/CURRENT_PROJECT_VERSION = [^;]+;/g, `CURRENT_PROJECT_VERSION = ${build};`, "ビルド番号"],
  [/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${version};`, "バージョン"],
  [/TARGETED_DEVICE_FAMILY = "1,2";/g, `TARGETED_DEVICE_FAMILY = "1";`, "対応機種"],
]);

// ---- 2. Info.plist ----
edit("App/Info.plist", [
  [/(<key>CFBundleDevelopmentRegion<\/key>\s*<string>)[^<]*/, "$1ja", "言語"],
  [/<string>armv7<\/string>/, "<string>arm64</string>", "CPU"],
  // 縦向き固定
  [/\s*<string>UIInterfaceOrientationLandscape(Left|Right)<\/string>/g, "", "画面の向き"],
  // 暗号化は HTTPS だけ。これが無いとビルドごとに輸出規制の質問に答えるまで配れない。
  [/<\/dict>\s*<\/plist>\s*$/, "\t<key>ITSAppUsesNonExemptEncryption</key>\n\t<false/>\n</dict>\n</plist>\n", "輸出規制"],
]);

// ---- 3. アイコンと起動画面 ----
// Android 用の 512px アイコンから、Mac 標準の sips で作る。
// App Store は透過つきのアイコンを受け付けないので、一度 JPEG を通して透過を捨てる。
const SRC = path.join(ROOT, "android-res", "play-store-icon-512.png");
const ASSETS = path.join(APP, "App", "Assets.xcassets");
const TMP = path.join(ROOT, "icon-tmp.jpg");
const sips = (...a) => execFileSync("sips", a, { stdio: "ignore" });
const JPEG = ["-s", "format", "jpeg", "-s", "formatOptions", "100"];

sips(...JPEG, "-z", "1024", "1024", SRC, "--out", TMP);
sips("-s", "format", "png", TMP, "--out", path.join(ASSETS, "AppIcon.appiconset", "AppIcon-512@2x.png"));

sips(...JPEG, "--padToHeightWidth", "2732", "2732", "--padColor", "FAF8F4", SRC, "--out", TMP);
for (const n of ["", "-1", "-2"]) {
  sips("-s", "format", "png", TMP, "--out", path.join(ASSETS, "Splash.imageset", "splash-2732x2732" + n + ".png"));
}
console.log(`完了: ${version} (${build})`);
