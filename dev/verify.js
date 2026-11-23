// tool-1 端對端驗證:假資料 → 完整流程 → 報表檢查 → 匯出檔再檢查一次。
// 跑法:npm install && node make-fixtures.js && node verify.js
// 詳見 README.md。任何檢查失敗會以非零碼結束,輸出與截圖在 out/。
const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

const CHROMIUM = process.env.CHROMIUM || '/opt/pw-browsers/chromium';
const FIX = path.join(__dirname, 'fixtures');
const OUT = path.join(__dirname, 'out');
fs.mkdirSync(OUT, { recursive: true });

// 沙盒連不到 CDN:把 index.html 的 CDN 引用換成 node_modules 的本機檔,放進暫存副本
function makeLocalCopy() {
  const src = path.join(__dirname, '..', 'tool-1');
  const dst = path.join(OUT, 'tool1copy');
  fs.mkdirSync(dst, { recursive: true });
  fs.copyFileSync(path.join(src, 'app.js'), path.join(dst, 'app.js'));
  // chart.js 的 package exports 不含 dist 路徑,直接組實體路徑
  fs.copyFileSync(path.join(__dirname, 'node_modules', 'chart.js', 'dist', 'chart.umd.js'), path.join(dst, 'chart.umd.min.js'));
  fs.copyFileSync(path.join(__dirname, 'node_modules', 'papaparse', 'papaparse.min.js'), path.join(dst, 'papaparse.min.js'));
  let html = fs.readFileSync(path.join(src, 'index.html'), 'utf8');
  html = html
    .replace(/https:\/\/cdnjs\.cloudflare\.com\/[^"]*papaparse[^"]*/g, 'papaparse.min.js')
    .replace(/https:\/\/cdn\.jsdelivr\.net\/[^"]*chart[^"]*/g, 'chart.umd.min.js');
  fs.writeFileSync(path.join(dst, 'index.html'), html);
  return path.join(dst, 'index.html');
}

const failures = [];
function check(name, cond, detail) {
  const ok = !!cond;
  console.log(`${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures.push(name);
}

async function runFlow(page) {
  await page.setInputFiles('#file-all', ['apple.csv', 'spotify.csv', 'youtube.csv'].map(f => path.join(FIX, f)));
  await page.waitForTimeout(1200);
  await page.selectOption('#period-select', 'all');
  await page.click('#btn-generate');
  await page.waitForTimeout(600);
  if (await page.isVisible('#fuzzy-section')) { await page.click('#btn-fuzzy-next'); await page.waitForTimeout(600); }
  if (await page.isVisible('#orphan-section')) { await page.click('#btn-final-generate'); await page.waitForTimeout(600); }
  await page.waitForSelector('#report.active', { timeout: 5000 });
  await page.waitForTimeout(1200);
}

// 報表內容檢查(畫面版與匯出版共用)
async function inspect(page) {
  return page.evaluate(() => {
    const out = {};
    const trend = Chart.getChart(document.getElementById('chart-trend'));
    out.trendLegend = trend ? trend.legend.legendItems.map(i => ({ text: i.text, fill: String(i.fillStyle) })) : null;
    const at = Chart.getChart(document.getElementById('chart-ranking-alltime'));
    out.alltimeLabels = at ? at.data.labels.length : -1;
    out.matchSummaryText = document.getElementById('match-summary').innerText;
    out.headerCount = document.querySelectorAll('#data-table thead th').length;
    out.rowCells = document.querySelector('#data-tbody tr') ? document.querySelector('#data-tbody tr').querySelectorAll('td').length : -1;
    out.cmpUp = document.querySelectorAll('#data-tbody .cmp-avg.up').length;
    out.cmpDown = document.querySelectorAll('#data-tbody .cmp-avg.down').length;
    out.rows = document.querySelectorAll('#data-tbody tr').length;
    out.splitEpisodes = [...document.querySelectorAll('#data-tbody tr')]
      .filter(tr => /^#(29|30)｜/.test(tr.cells[1].textContent.trim()))
      .map(tr => [tr.cells[1].textContent.trim().slice(0, 3),
        ...[...tr.cells].slice(2, 6).map(td => Number(td.textContent.replace(/,/g, '').trim()))])
      .sort();
    out.cmpDash = [...document.querySelectorAll('#data-tbody tr')].filter(tr => {
      const tds = tr.querySelectorAll('td');
      return tds[6] && tds[6].innerText.trim() === '—';
    }).length;
    return out;
  });
}

function assertReport(r, label) {
  check(label + '：同名上下集各自保留三平台次數與總計',
    JSON.stringify(r.splitEpisodes) === JSON.stringify([['#29', 736, 792, 1708, 3236], ['#30', 873, 881, 419, 2173]]));
  check(`${label}:趨勢圖圖例有三個平台`, r.trendLegend && r.trendLegend.length === 3);
  const badFill = (r.trendLegend || []).filter(i => !/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(i.fill) && !/^rgba?\(/.test(i.fill));
  check(`${label}:圖例填色都是合法色碼`, badFill.length === 0, badFill.map(i => i.text + '=' + i.fill).join(', '));
  check(`${label}:開播至今 TOP10 圖有 10 筆`, r.alltimeLabels === 10, 'labels=' + r.alltimeLabels);
  check(`${label}:橫排數字有開播至今單集中位數`, r.matchSummaryText.includes('開播至今單集中位數'));
  check(`${label}:中位數旁標出計算範圍(起日・集數)`, /\d{4}\/\d{2}\/\d{2} 起・共 \d+ 集/.test(r.matchSummaryText), (r.matchSummaryText.match(/\d{4}\/\d{2}\/\d{2} 起・共 \d+ 集/) || ['(沒有)'])[0]);
  // v16 新增影音版欄(th 恆在、無影音版資料時該欄 CSS 隱藏且不產生 td),故表頭 9 欄、資料列仍 8 格
  check(`${label}:表頭 9 欄、資料列 8 格(無影音版時)`, r.headerCount === 9 && r.rowCells === 8, `th=${r.headerCount} td=${r.rowCells}`);
  check(`${label}:比較欄有紅升也有綠降`, r.cmpUp > 0 && r.cmpDown > 0, `up=${r.cmpUp} down=${r.cmpDown}`);
  check(`${label}:缺平台的集數顯示 —`, r.cmpDash > 0, `dash=${r.cmpDash}`);
}

(async () => {
  const indexPath = makeLocalCopy();
  const browser = await chromium.launch({ executablePath: CHROMIUM, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));

  await page.goto('file://' + indexPath);
  await runFlow(page);
  check('畫面版:全程無 JS 例外', errors.length === 0, errors.join('; '));
  const live = await inspect(page);
  assertReport(live, '畫面版');

  const matching = await page.evaluate(() => {
    const name = '一起走過城市巷弄與山林步道的四季觀察筆記';
    const row = title => ({ title, plays: 10, releaseDate: '2026-03-10' });
    const stayApart = (a, b) => {
      const merged = mergeFirstPass([row(a)], [row(b)], []);
      return merged.length === 2 && !findFuzzyPairs(merged).length;
    };
    const same = mergeFirstPass([row('＃０６｜' + name + '（上）')], [row('EP.6 ' + name + '（上集）')], []);
    const missing = mergeFirstPass([row('第6集 ' + name)], [row(name)], []);
    const unclear = mergeFirstPass([row('#6｜' + name), row('#7｜' + name)], [row(name)], []);
    const suggestions = findFuzzyPairs(unclear);
    const tail = mergeFirstPass([row(name + '：春天'), row(name + '：秋天')], [], []);
    const videoRow = title => parsePlatformCSV('yt', [{ '影片標題': title, '觀看次數': '3' }])[0];
    const videos = matchYtByEpisodeNumber([videoRow('#6｜' + name + '（上）')], [videoRow('EP6 ' + name + '（下）')]);
    const bothRoles = mergeFirstPass([], [], [
      makeYtCombinedItem(videoRow(name), null), makeYtCombinedItem(null, videoRow(name)),
    ]);
    const markedVideo = makeYtCombinedItem(videoRow('EP6 ' + name), videoRow('#6｜' + name + '（下）'));
    const mixed = mergeFirstPass([row('第6集 ' + name + '（上）')], [], [markedVideo]);
    return {
      same: same.length === 1 && same[0].spotify === 10 && same[0].apple === 10,
      noNumber: missing.length === 1 && missing[0].spotify === 10,
      ambiguous: unclear.length === 3 && suggestions.length === 1 && !suggestions[0].defaultChecked,
      numbers: stayApart('#6｜' + name, '#7｜' + name),
      parts: stayApart(name + '（上）', name + '（下）'),
      suffix: tail.length === 2 && tail.every(d => !d._dup),
      video: videos.matched.length === 0 && videos.remainP.length === 1 && videos.remainV.length === 1,
      bothRoles: bothRoles.length === 1 && !bothRoles[0]._dup && bothRoles[0].youtubePodcast === 3 && bothRoles[0].youtubeVideo === 3,
      videoPart: mixed.length === 2 && !findFuzzyPairs(mixed).length,
    };
  });
  check('同集在不同平台使用全形編號或不同集數格式仍可配對', matching.same);
  check('某平台省略編號且全標題只有一個編號時仍可配對', matching.noNumber);
  check('缺編號且同標題對應多集時，保留資料並交由人工勾選', matching.ambiguous);
  check('同日上架但集數編號不同的同名集數分列', matching.numbers);
  check('只有上下集標記不同的標題分列', matching.parts);
  check('無編號的系列長標題以完整副標區分', matching.suffix);
  check('兩份 YouTube 資料編號相同但上下集不同時分列', matching.video);
  check('YouTube 兩個版本配對到同一集時分欄計算', matching.bothRoles);
  check('只有影音版有分集標記時，後續跨平台配對也會採用', matching.videoPart);

  // 中位數交叉驗證(v16.1,原為平均):期間=開播至今、孤兒全保留時,state.merged 就是完整資料集,
  // 可用另一條路徑(app.js 自己的 median() 函式)重算比對。
  const cross = await page.evaluate(() => {
    // v16.2:基準只計入每個上傳平台都「有數據」(非空白、大於 0)的集數;這裡用獨立寫法重算,不呼叫 hasPlays
    const complete = state.merged.filter(d => (state.uploadedPlatforms || []).every(p => d[p] !== null && d[p] > 0));
    const crossMedian = median(complete.map(d => d.total));
    const byNum = n => state.merged.find(d => d.title.startsWith(`第${n}集`));
    const e9 = byNum(9), e10 = byNum(10);
    return { crossMedian, stateMedian: state.allTimeMedian,
      noteCount: (document.getElementById('match-summary').innerText.match(/共 (\d+) 集/) || [])[1] === String(state.allTimeMedianCount),
      // v18:第 8 集 YouTube 有兩支同標題(1777 與 5,小的排在後面),取較大值 → 應是 1777,且標記 _dup
      dupMax: byNum(8) && byNum(8).youtubePodcast === 1777 && byNum(8)._dup === true,
      blankIsNull: e9 && e9.apple === null,          // 第 9 集 Apple 空白 → 缺資料,不是 0
      zeroStaysZero: e10 && e10.apple === 0,         // 第 10 集 Apple 明確 0 → 保留 0
      blankExcluded: complete.every(d => !d.title.startsWith('第9集') && !d.title.startsWith('第10集')) };
  });
  check('畫面版:單集中位數交叉驗證一致', cross.crossMedian === cross.stateMedian, JSON.stringify(cross));
  check('畫面版:中位數旁標的集數 = 實際母體集數', cross.noteCount);
  check('畫面版:同標題重複影片取較大值(1777,不是被後面的 5 蓋掉)', cross.dupMax);
  check('畫面版:Apple 空白視為缺資料(null),不是 0', cross.blankIsNull);
  check('畫面版:Apple 明確 0 保留為 0、但與空白一樣不進中位數基準', cross.zeroStaysZero && cross.blankExcluded);

  await page.screenshot({ path: path.join(OUT, 'report.png'), fullPage: true });

  // 匯出檔驗證
  const dlPromise = page.waitForEvent('download', { timeout: 30000 });
  await page.click('#btn-export-html');
  const dl = await dlPromise;
  const exportPath = path.join(OUT, 'export.html');
  await dl.saveAs(exportPath);

  const page2 = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors2 = [];
  page2.on('pageerror', e => errors2.push(e.message));
  await page2.route('**cdn.jsdelivr.net/**', route =>
    route.fulfill({ path: path.join(OUT, 'tool1copy', 'chart.umd.min.js'), contentType: 'application/javascript' }));
  await page2.route('**fonts.googleapis.com/**', r => r.fulfill({ body: '', contentType: 'text/css' }));
  await page2.route('**fonts.gstatic.com/**', r => r.abort());
  await page2.goto('file://' + exportPath);
  await page2.waitForTimeout(2000);
  check('匯出版:全程無 JS 例外', errors2.length === 0, errors2.join('; '));
  const exported = await inspect(page2);
  assertReport(exported, '匯出版');
  await page2.screenshot({ path: path.join(OUT, 'export.png'), fullPage: true });

  // ---- v18 新情境:YouTube 檔案不限兩份(Podcast 版 + 兩份影音版播放清單) ----
  const page3 = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors3 = [];
  page3.on('pageerror', e => errors3.push(e.message));
  await page3.goto('file://' + indexPath);
  await page3.setInputFiles('#file-all', ['apple.csv', 'spotify.csv', 'youtube.csv', 'youtube_video_a.csv', 'youtube_video_b.csv'].map(f => path.join(FIX, f)));
  await page3.waitForTimeout(1200);
  await page3.selectOption('#period-select', 'all');
  await page3.click('#btn-generate');
  await page3.waitForTimeout(600);
  const roleScreen = await page3.evaluate(() => ({
    visible: document.getElementById('ytrole-section').style.display === 'block',
    roles: [...document.querySelectorAll('.ytrole-select')].map(s => s.value),
    n: state.ytFiles.length,
    swapHidden: document.getElementById('btn-ytrole-swap').style.display === 'none',
    continueEnabled: !document.getElementById('btn-ytrole-continue').disabled,
  }));
  check('多影音版:3 份 YouTube 都被收下(沒有兩份上限)', roleScreen.n === 3, 'n=' + roleScreen.n);
  check('多影音版:角色確認畫面依標題建議 Podcast / 影音 / 影音', JSON.stringify(roleScreen.roles) === JSON.stringify(['podcast', 'video', 'video']), JSON.stringify(roleScreen.roles));
  check('多影音版:三份時「互換角色」按鈕隱藏、可按下一步', roleScreen.swapHidden && roleScreen.continueEnabled);
  await page3.click('#btn-ytrole-continue'); await page3.waitForTimeout(600);
  if (await page3.isVisible('#fuzzy-section')) { await page3.click('#btn-fuzzy-next'); await page3.waitForTimeout(600); }
  if (await page3.isVisible('#orphan-section')) { await page3.click('#btn-final-generate'); await page3.waitForTimeout(600); }
  await page3.waitForSelector('#report.active', { timeout: 5000 });
  await page3.waitForTimeout(800);
  const mv = await page3.evaluate(() => {
    const m = state.merged;
    const withAll = m.filter(d => ['apple', 'spotify', 'youtubePodcast'].every(p => d[p] !== null && d[p] > 0));
    const sorted = withAll.map(d => d.apple + d.spotify + d.youtubePodcast).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const expectMedian = sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
    return {
      hasVideo: state.hasVideoSource,
      videoRows: (state.ytVideoRows || []).length,
      withVideo: m.filter(d => d.youtubeVideo !== null).length,
      baseline: state.baselinePlatforms,
      stateMedian: state.allTimeMedian, expectMedian, count: state.allTimeMedianCount, expectCount: withAll.length,
      note: document.getElementById('match-summary').innerText.includes('不含影音版'),
    };
  });
  check('多影音版:兩份影音版合併、同一影片 ID 只算一次(A 6 列 + B 7 列,其中 1 列與 A 同 ID → 12)', mv.hasVideo && mv.videoRows === 12, JSON.stringify({ videoRows: mv.videoRows }));
  check('多影音版:影音版有掛回對應的單集', mv.withVideo >= 10, 'withVideo=' + mv.withVideo);
  check('多影音版:中位數基準不含影音版(平台只有 Apple/Spotify/YouTube Podcast)', JSON.stringify(mv.baseline) === JSON.stringify(['apple', 'spotify', 'youtubePodcast']), JSON.stringify(mv.baseline));
  check('多影音版:中位數 = 獨立重算的「不含影音版」中位數', mv.stateMedian === mv.expectMedian && mv.count === mv.expectCount, JSON.stringify(mv));
  check('多影音版:橫排數字註明「不含影音版」', mv.note);
  check('多影音版:全程無 JS 例外', errors3.length === 0, errors3.join('; '));

  await browser.close();
  console.log(failures.length === 0
    ? '\n全部通過。截圖在 dev/out/,交付前記得仍要提醒維護者用真瀏覽器看一眼。'
    : `\n${failures.length} 項失敗:${failures.join(' / ')}`);
  process.exit(failures.length === 0 ? 0 : 1);
})().catch(e => { console.error(e); process.exit(1); });
