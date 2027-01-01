// シミュレータでの動作確認用に、接続先を手元の Firebase エミュレータへ差し替える。
// 確認のたびに本番へ匿名アカウントが増えるのを防ぐため。
// TestFlight に送るビルドでは絶対に使わないこと。
import fs from "fs";

const html = "ios/App/App/public/index.html";
let s = fs.readFileSync(html, "utf-8");
const mark = "    db = fsMod.getFirestore(fbApp);\n";
if (s.split(mark).length !== 2) throw new Error("差し込み位置が見つかりません");
s = s.replace(mark, mark +
  '    authMod.connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });\n' +
  '    fsMod.connectFirestoreEmulator(db, "127.0.0.1", 8080);\n');
fs.writeFileSync(html, s);

const plist = "ios/App/App/Info.plist";
let p = fs.readFileSync(plist, "utf-8");
p = p.replace(/<\/dict>\s*<\/plist>\s*$/,
  "\t<key>NSAppTransportSecurity</key>\n\t<dict>\n\t\t<key>NSAllowsArbitraryLoads</key>\n\t\t<true/>\n\t</dict>\n</dict>\n</plist>\n");
fs.writeFileSync(plist, p);

fs.writeFileSync("firebase.json", JSON.stringify({
  firestore: { rules: "firestore.rules" },
  emulators: { auth: { port: 9099 }, firestore: { port: 8080 }, ui: { enabled: false } },
}));
console.log("ok 接続先をエミュレータに変更");
