// ヒトテマ(旧なんでも屋さん / jobchain)の求人データから、Googleしごと検索(Google for Jobs)と
// 求人アグリゲーター(Indeed・求人ボックスなど)向けの、クロール可能な
// 静的ページ/サイトマップ/フィードを自動生成するスクリプト。
//
// GitHub Actions(.github/workflows/generate-job-pages.yml)から
// 定期的に実行される想定。firebase-admin(サービスアカウント認証)で
// Firestoreのjobs/accountsコレクションを直接読み取り、
// リポジトリ内に静的ファイルを書き出す。
//
// 注意: このスクリプトはヒトテマ本体(index.html)のアプリ内ロジックには
// 一切手を加えない。あくまで検索エンジン向けの「もう1枚の入り口」を
// 追加で生成するだけで、実際の応募・チャットなどの操作は
// 必ずindex.html(本体アプリ)側で行われる。

import admin from "firebase-admin";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

// ↓サイトのURLを変更した場合(ユーザー名変更やカスタムドメイン化など)は、
// 必ずここも書き換えること。
const SITE_BASE_URL = "https://ut181749ut.github.io/hitotema";
const SITE_NAME = "ヒトテマ";

// この文字数未満しか説明文が書かれていない求人は、内容が薄すぎるため
// 検索エンジン向けページを作らない(質の低いページを量産するとサイト
// 全体の評価を下げかねないため)。アプリ本体では通常通り表示され続ける。
const MIN_DESCRIPTION_LENGTH = 20;

// 求人ごとのvalidThrough(有効期限)。実行のたびにこの日数だけ延長する。
// → もしこのワークフローが何らかの理由で動かなくなっても、この日数が
//    過ぎれば自動的に「掲載終了」とみなされ、古い求人が検索結果に
//    残り続ける事態を防げる(Googleのガイドライン上もこれが推奨されている)。
const VALID_THROUGH_DAYS = 7;

// 求人の「日時」(例 "2026-10-04T09:00")を過ぎたかどうか。過ぎた求人は掲載終了。
// 日本国内の仕事の現地時刻として入力されるので、日本時間として判定する。
// index.html / app/www/index.html の workDateToTime と必ず同じ判定にすること。
// 日時を指定していない求人には期限がない。
function workDateToTime(v) {
  const m = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2}))?/.exec(v || "");
  if (!m) return NaN;
  return new Date(`${m[1]}T${m[2] || "23:59"}:00+09:00`).getTime();
}
function isExpiredJob(job, now) {
  const t = workDateToTime(job.work_date);
  return !isNaN(t) && t <= now.getTime();
}

export function escapeHtml(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

// JSON.stringify()はHTMLの特殊文字(特に "</script" という並び)をエスケープしない。
// 求人タイトル・説明文はユーザーが自由に入力できる値なので、万一
// "</script>...<script>...</script>" のような文字列が含まれていた場合、
// そのままJSON-LDの<script>タグに埋め込むと、そこでタグが閉じられて
// 任意のHTML/スクリプトが注入されてしまう(XSS)。
// "<" を "<" に置き換えることで、有効なJSONのまま安全に埋め込める。
export function jsonLdToSafeScript(data) {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}

// XMLのCDATAセクションは "]]>" という並びが来るとそこで終了してしまう。
// ユーザー入力(求人タイトル・説明文など)に偶然この並びが含まれていても
// フィードのXML構造が壊れないよう、間に空白を入れて無害化する。
export function safeCdata(s) {
  return String(s ?? "").replace(/]]>/g, "]] >");
}

export function textToHtmlParagraphs(text) {
  const esc = escapeHtml(text || "");
  return esc
    .split(/\n{2,}/)
    .map((para) => `<p>${para.replace(/\n/g, "<br>")}</p>`)
    .join("");
}

// 報酬は日本円のみ。このサイトは掲載だけを行い、支払いには関与しないため、
// 支払い方法という概念そのものを持たない。
export function fmtReward(n) { return "¥" + Number(n || 0).toLocaleString("ja-JP"); }

function initFirebaseAdmin() {
  const serviceAccountJson = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!serviceAccountJson) {
    console.error("環境変数 FIREBASE_SERVICE_ACCOUNT が設定されていません(GitHub Actionsのsecretsを確認してください)。");
    process.exit(1);
  }
  let serviceAccount;
  try {
    serviceAccount = JSON.parse(serviceAccountJson);
  } catch (e) {
    console.error("FIREBASE_SERVICE_ACCOUNT の中身がJSONとして読み込めませんでした。", e.message);
    process.exit(1);
  }
  admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
  return admin.firestore();
}

export function buildJobPageHtml(job, employerName, now) {
  const rewardText = fmtReward(job.reward);
  const location = (job.location || "").trim();
  const isRemote = !location || /オンライン|リモート|remote|在宅/i.test(location);
  const pageUrl = `${SITE_BASE_URL}/jobs/${job.id}.html`;
  const appUrl = `${SITE_BASE_URL}/#job-${job.id}`;
  const locationLabel = location || "オンライン/リモート";

  // ロングテールSEOを意識し、タイトル・meta descriptionに
  // 「仕事の種類 × 場所 × 報酬」の組み合わせを自然に含める。
  const pageTitle = `${job.title}｜${locationLabel}の求人(報酬${rewardText}) - ${SITE_NAME}`;
  const metaDescription = `${job.title}。場所: ${locationLabel}。報酬: ${rewardText}。${SITE_NAME}に掲載中の求人です。登録不要・匿名で応募できます。`;

  // 日時が指定されている求人は、その日時で掲載が終わる。それより長い
  // 有効期限を検索エンジンに伝えないようにする。
  const defaultEnd = now.getTime() + VALID_THROUGH_DAYS * 24 * 60 * 60 * 1000;
  const workTime = workDateToTime(job.work_date);
  const validThrough = new Date(isNaN(workTime) ? defaultEnd : Math.min(defaultEnd, workTime)).toISOString();

  const jobLocationFields = isRemote
    ? {
        jobLocationType: "TELECOMMUTE",
        applicantLocationRequirements: { "@type": "Country", name: "Japan" },
      }
    : {
        jobLocation: {
          "@type": "Place",
          address: { "@type": "PostalAddress", addressLocality: location, addressCountry: "JP" },
        },
      };

  const jsonLd = {
    "@context": "https://schema.org/",
    "@type": "JobPosting",
    title: job.title,
    description: textToHtmlParagraphs(job.description),
    identifier: { "@type": "PropertyValue", name: SITE_NAME, value: job.id },
    datePosted: job.created_at,
    validThrough,
    employmentType: ["OTHER"],
    hiringOrganization: { "@type": "Organization", name: employerName },
    directApply: false,
    // baseSalary はあえて入れていない。schema.org の単位は HOUR / DAY / WEEK /
    // MONTH / YEAR しかなく、ヒトテマの報酬は「その仕事1件に対する総額」なので
    // どれにも当てはまらない。たとえば1万5千円の単発を DAY として出すと
    // 「日給1万5千円の仕事」に見えてしまい、応募者に誤解を与える。
    // 報酬額はページ本文と job-feed.xml には出しているので、求職者には見える。
    // 単位を決められる形(時給制など)を導入するまでは、ここは空のままにすること。
    ...jobLocationFields,
  };
  // 備考: 報酬(reward)はこのサイトでは「単発の仕事1件あたりの固定報酬」であり、
  // schema.orgのbaseSalary(時給・日給・月給・年俸などの単位が前提)には
  // 正確に対応しないため、誤解を招く構造化データにしないよう、あえて
  // baseSalaryは出力していない。報酬額はページ本文とmeta descriptionに
  // 通常のテキストとして明記している。

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(pageTitle)}</title>
<meta name="description" content="${escapeHtml(metaDescription)}">
<link rel="canonical" href="${pageUrl}">
<script type="application/ld+json">${jsonLdToSafeScript(jsonLd)}</script>
<style>
  body { font-family: system-ui, -apple-system, "Hiragino Sans", sans-serif; max-width: 680px; margin: 0 auto; padding: 24px 18px 60px; line-height: 1.7; color: #1b1f24; background: #fffdf8; }
  .meta { color: #555; font-size: 14px; margin-bottom: 18px; }
  .meta span { display: inline-block; margin-right: 14px; }
  .reward { font-size: 20px; font-weight: 700; margin-bottom: 18px; }
  .apply-btn { display: inline-block; margin-top: 12px; padding: 12px 28px; background: #a8790a; color: #fff; text-decoration: none; border-radius: 8px; font-weight: 600; }
  .back { display: inline-block; margin-top: 28px; font-size: 13px; color: #a8790a; }
  .desc p { margin: 0 0 1em; }
  footer { margin-top: 40px; font-size: 12px; color: #888; }
</style>
</head>
<body>
  <h1>${escapeHtml(job.title)}</h1>
  <div class="meta">
    <span>場所: ${escapeHtml(locationLabel)}</span>
    <span>投稿者: ${escapeHtml(employerName)}</span>
  </div>
  <div class="reward">報酬: ${escapeHtml(rewardText)}</div>
  <div class="desc">${textToHtmlParagraphs(job.description)}</div>
  <a class="apply-btn" href="${appUrl}">この求人に応募する(${SITE_NAME}アプリで開く)</a>
  <br>
  <a class="back" href="${SITE_BASE_URL}/jobs/">← 求人一覧に戻る</a>
  <footer>このページは <a href="${SITE_BASE_URL}/">${SITE_NAME}</a> に掲載されている求人情報をもとに自動生成されています。応募・チャットなどの実際の操作は、上のボタンからアプリ内で行えます。</footer>
</body>
</html>
`;
}

async function main() {
  const db = initFirebaseAdmin();

  console.log("Firestoreから求人・アカウント情報を取得しています...");
  const [jobsSnap, accountsSnap] = await Promise.all([
    db.collection("jobs").get(),
    db.collection("accounts").get(),
  ]);

  const accountsById = new Map();
  accountsSnap.forEach((doc) => accountsById.set(doc.id, doc.data()));

  const now = new Date();
  const openJobs = [];
  jobsSnap.forEach((doc) => {
    const job = { id: doc.id, ...doc.data() };
    if (!job.is_open) return; // 締め切り済みの求人は検索向けページを作らない(=掲載終了として扱う)
    if (isExpiredJob(job, now)) return; // 日時を過ぎた求人も掲載終了(サイト側の表示と同じ扱い)
    if (!job.description || job.description.trim().length < MIN_DESCRIPTION_LENGTH) return; // 内容が薄い求人は対象外
    openJobs.push(job);
  });
  console.log(`対象の求人: ${openJobs.length}件 / 全${jobsSnap.size}件`);

  const jobsDir = path.join(REPO_ROOT, "jobs");
  fs.rmSync(jobsDir, { recursive: true, force: true }); // 前回生成分をクリア(締め切られた求人のページを残さないため)
  fs.mkdirSync(jobsDir, { recursive: true });

  // lastmodは「このページを最後に実質的に変更した日時」を表すもの。
  // トップページ・求人一覧インデックスは求人の増減で中身が変わり続けるため
  // 実行時刻(now)を、個別求人ページは投稿後に内容が変わらない前提のため
  // 投稿日時(created_at)を使う(= 実行のたびに全ページの日時を「今」に
  // 更新してしまうと、Googleに「鮮度の水増し」とみなされクロール優先度が
  // かえって下がりかねないため)。
  const sitemapEntries = [
    { loc: `${SITE_BASE_URL}/`, lastmod: now.toISOString() },
    { loc: `${SITE_BASE_URL}/jobs/`, lastmod: now.toISOString() },
    // 規約とプライバシーポリシーもクロールさせる(ストアの審査でURLを
    // 求められるページなので、検索から辿れないと不自然)。
    { loc: `${SITE_BASE_URL}/terms.html`, lastmod: now.toISOString() },
    { loc: `${SITE_BASE_URL}/privacy.html`, lastmod: now.toISOString() },
  ];
  const indexEntries = [];

  for (const job of openJobs) {
    const employerAccount = accountsById.get(job.employer_id);
    // Googleの公式ガイドラインでは、匿名での採用の場合は
    // hiringOrganization.name に "confidential" を使うことが
    // 明示的に認められている。ヒトテマは匿名投稿が前提のため、
    // アカウントが削除済み/取得できない場合はこれに倣う。
    const employerName = (employerAccount && !employerAccount.is_deleted && employerAccount.name)
      ? employerAccount.name
      : "confidential";

    const html = buildJobPageHtml(job, employerName, now);
    fs.writeFileSync(path.join(jobsDir, `${job.id}.html`), html, "utf-8");

    let jobLastmod = now.toISOString();
    if (job.created_at) {
      const createdDate = new Date(job.created_at);
      if (!isNaN(createdDate.getTime())) jobLastmod = createdDate.toISOString();
    }
    sitemapEntries.push({
      loc: `${SITE_BASE_URL}/jobs/${job.id}.html`,
      lastmod: jobLastmod,
    });
    indexEntries.push({
      id: job.id,
      title: job.title,
      location: (job.location || "").trim() || "オンライン/リモート",
      rewardText: fmtReward(job.reward),
      pageUrl: `${SITE_BASE_URL}/jobs/${job.id}.html`,
    });
  }

  // 求人一覧のクローラブルなインデックスページ(サイトマップに加え、
  // 通常のリンクを辿るクローラーからも見つけてもらえるようにする)。
  const indexHtml = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>求人一覧 - ${SITE_NAME}</title>
<meta name="description" content="${SITE_NAME}に掲載中の求人の一覧です。">
<link rel="canonical" href="${SITE_BASE_URL}/jobs/">
<style>
  body { font-family: system-ui, sans-serif; max-width: 680px; margin: 0 auto; padding: 24px 18px 60px; background: #fffdf8; color: #1b1f24; }
  ul { list-style: none; padding: 0; }
  li { border-bottom: 1px solid #e3e5e8; padding: 14px 0; }
  a { color: #a8790a; text-decoration: none; font-weight: 600; }
  .sub { color: #666; font-size: 13px; margin-top: 4px; }
</style>
</head>
<body>
  <h1>求人一覧</h1>
  ${indexEntries.length === 0 ? "<p>現在、募集中の求人はありません。</p>" : `<ul>
    ${indexEntries.map((e) => `<li><a href="${e.id}.html">${escapeHtml(e.title)}</a><div class="sub">${escapeHtml(e.location)} ・ ${escapeHtml(e.rewardText)}</div></li>`).join("\n    ")}
  </ul>`}
  <p><a href="${SITE_BASE_URL}/">← ${SITE_NAME}トップに戻る</a></p>
</body>
</html>
`;
  fs.writeFileSync(path.join(jobsDir, "index.html"), indexHtml, "utf-8");

  // sitemap.xml
  const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${sitemapEntries.map((e) => `  <url><loc>${e.loc}</loc><lastmod>${e.lastmod}</lastmod></url>`).join("\n")}
</urlset>
`;
  fs.writeFileSync(path.join(REPO_ROOT, "sitemap.xml"), sitemapXml, "utf-8");

  // robots.txt
  const robotsTxt = `User-agent: *\nAllow: /\nSitemap: ${SITE_BASE_URL}/sitemap.xml\n`;
  fs.writeFileSync(path.join(REPO_ROOT, "robots.txt"), robotsTxt, "utf-8");

  // 求人アグリゲーター向けの汎用XMLフィード。
  // Indeedなど「直接フィード連携(パートナー申請)」を受け付けている
  // サービスに申請する際の素材として使える、一般的なXML求人フィード形式。
  // ※この連携自体は各サービスへの申請・審査が必要で、ファイルを置くだけ
  //   では自動的には連携されない(詳しくはチャット内の説明を参照)。
  const feedXml = `<?xml version="1.0" encoding="UTF-8"?>
<source>
  <publisher>${SITE_NAME}</publisher>
  <publisherurl>${SITE_BASE_URL}/</publisherurl>
  <lastBuildDate>${now.toUTCString()}</lastBuildDate>
${openJobs.map((job) => {
  const employerAccount = accountsById.get(job.employer_id);
  const employerName = (employerAccount && !employerAccount.is_deleted && employerAccount.name) ? employerAccount.name : "confidential";
  const location = (job.location || "").trim() || "Japan";
  return `  <job>
    <title><![CDATA[${safeCdata(job.title)}]]></title>
    <date><![CDATA[${safeCdata(job.created_at)}]]></date>
    <referencenumber><![CDATA[${safeCdata(job.id)}]]></referencenumber>
    <url><![CDATA[${SITE_BASE_URL}/jobs/${job.id}.html]]></url>
    <company><![CDATA[${safeCdata(employerName)}]]></company>
    <city><![CDATA[${safeCdata(location)}]]></city>
    <country><![CDATA[Japan]]></country>
    <description><![CDATA[${safeCdata(job.description)}]]></description>
  </job>`;
}).join("\n")}
</source>
`;
  fs.writeFileSync(path.join(REPO_ROOT, "job-feed.xml"), feedXml, "utf-8");

  console.log(`生成完了: 求人ページ ${openJobs.length}件 / sitemap.xml / robots.txt / job-feed.xml`);
}

const isMainModule = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMainModule) {
  main().catch((err) => {
    console.error("生成処理でエラーが発生しました:", err);
    process.exit(1);
  });
}
