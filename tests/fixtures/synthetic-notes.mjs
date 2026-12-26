// Invented notes for near-duplicate tests and benchmarks. Deterministic per seed.
export const createRandom = (seed) => {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
};

const COMMON = "的 了 在 是 和 要 可以 需要 我們 他們 這個 那個 目前 之後 如果 因為 所以 已經 還沒 請 先 再 由 與 及 或 並 於 對 把 讓 給 用 做 看 說 到 從 為 有 沒有 一次 每天 本週 下週 上午 下午 確認 完成 更新 紀錄 說明 安排 檢查 調整 準備 開始 結束".split(" ");
const TOPICS = [
  "花園 玫瑰 澆水 土壤 肥料 修剪 溫室 種子 發芽 盆栽 日照 蚯蚓 堆肥 葉片 花苞 藤蔓 球根 移植 排水 除草 工具間 水管 遮陰 香草 薄荷",
  "圖書館 借書 還書 書架 目錄 讀者 閱覽室 兒童區 說故事 志工 期刊 編目 書籤 展覽 講座 預約 逾期 影印 地圖 古籍 書車 分館 書評 讀書會 索書號",
  "烘焙 麵粉 酵母 發酵 烤箱 奶油 砂糖 麵團 溫度 蛋白 模具 可頌 吐司 裝飾 巧克力 果醬 冷藏 秤重 攪拌 切割 出爐 試吃 包裝 配方 香草莢",
  "天文 望遠鏡 星座 月球 流星雨 觀測 曝光 濾鏡 赤道儀 行星 光害 夜空 銀河 目鏡 校準 追蹤 日食 彗星 星圖 露水 暖暖包 停機坪 山頂 雲量 視寧度",
  "合唱團 音高 和聲 指揮 排練 樂譜 發聲 節拍 低音 高音 伴奏 鋼琴 演出 舞台 站位 服裝 呼吸 咬字 錄音 曲目 謝幕 觀眾 彩排 節目單 掌聲",
  "郵局 包裹 信件 郵票 分揀 投遞 路線 櫃台 掛號 收件人 地址 郵差 信箱 國際 海運 稅單 封箱 秤台 條碼 叫號 印章 明信片 集郵 倉庫 班次",
].map((words) => words.split(" "));
const LATIN = "garden library recipe orbit melody parcel checklist draft weekly review summary notes harbor lantern meadow pebble ribbon saddle timber velvet".split(" ");

const pick = (words, random) => words[Math.min(words.length - 1, Math.floor(random() ** 1.6 * words.length))];

/** A Markdown note of about `words` words with headings, lists and mixed scripts. */
export const syntheticWords = (words, random) => {
  const topic = TOPICS[Math.floor(random() * TOPICS.length)];
  return Array.from({ length: words }, () => {
    const roll = random();
    if (roll < 0.05) return ` ${pick(LATIN, random)} `;
    if (roll < 0.09) return String(Math.floor(random() * 2000));
    if (roll < 0.14) return pick(TOPICS[Math.floor(random() * TOPICS.length)], random);
    return roll < 0.55 ? pick(COMMON, random) : pick(topic, random);
  });
};

export const renderNote = (words, random) => {
  let markdown = "## 摘要\n\n";
  words.forEach((word, index) => {
    markdown += word;
    if (index % 11 === 10) markdown += random() < 0.7 ? "，" : "。";
    if (index % 45 === 44) markdown += random() < 0.5 ? "\n\n" : "\n- ";
  });
  return `${markdown}\n`;
};

/** Changes `rate` of the words: replaced, removed or inserted next to. */
export const editWords = (words, rate, random, mode) => {
  const count = Math.floor(words.length * rate);
  const chosen = new Set();
  while (chosen.size < count) chosen.add(Math.floor(random() * words.length));
  const other = () => pick(TOPICS[Math.floor(random() * TOPICS.length)], random);
  return words.flatMap((word, index) => {
    if (!chosen.has(index)) return [word];
    if (mode === "replace") return [other()];
    return mode === "remove" ? [] : [word, other()];
  });
};

/** Same words, different line breaks, bullets, emphasis, punctuation and width. */
export const reformatNote = (markdown) => markdown
  .replace("## 摘要", "**摘要**")
  .replaceAll("\n- ", "\r\n\r\n* ")
  .replaceAll("，", ", ")
  .replaceAll("。", ".\n")
  .replace(/[0-9]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) + 0xfee0));
