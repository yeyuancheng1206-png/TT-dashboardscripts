// ==UserScript==
// @name         TTP WMS 一单一看板
// @namespace    yqn.ttp.singleboard
// @version      0.2.10
// @description  在 TikTok WMS 页面内看单品单件（一单一）拣选单的拣货和复核进度：一张拣选单一张卡片，写共多少单；还没拣完的写已拣多少单；复核中的写已复核多少单、每个复核员复核了多少、第一个到最后一个包裹用了多久；带各应出库日期的出库单数
// @homepageURL  https://github.com/yeyuancheng1206-png/TT-dashboardscripts
// @updateURL    https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-single-board.user.js
// @downloadURL  https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-single-board.user.js
// @match        https://wms-ttp.tiktokw.us/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @sandbox      raw
// @noframes
// ==/UserScript==

(function () {
  'use strict';
  const IN_PAGE = typeof window !== 'undefined' && typeof document !== 'undefined';
  // 脚本申请了油猴的存储权限，这种情况下脚本里的 window 可能是油猴包过一层的，页面真正的 window 是 unsafeWindow。
  // WMS 的签名组件挂在页面自己的 XMLHttpRequest 上，取数必须用 PAGE 上的那个
  const PAGE = IN_PAGE ? ((typeof unsafeWindow !== 'undefined' && unsafeWindow) || window) : null;
  if (IN_PAGE && PAGE.__ttpSingleBoard) return;
  // 油猴提供的存储函数。不是通过油猴运行时（直接注入页面）它们不存在，这时记在页面的 localStorage 里
  const gm = {
    get: typeof GM_getValue === 'function' ? GM_getValue : null,
    set: typeof GM_setValue === 'function' ? GM_setValue : null,
  };

  const CONFIG = {
    pick: {
      apiPath: '/api/v1/supply_chain_wms/pc/outbound/list_pick_order_request',
      // 看板上有哪些拣选单：操作类型是「单品单件」(40) 的普通拣选单(1)，状态 已创建(300) / 待拣选(303) / 已分配(350) / 拣选中(301) / 已拣选(302) / 复核中(701)
      // ——用户 2026-12-07 贴的筛选条件。复核完的（702）和拣选取消的（600）不拉，所以复核完的卡片会自己从看板上消失
      filter: { pick_order_status: [300, 303, 350, 301, 302, 701], pick_order_op_type: 40, pick_order_type_list: [1], zone_pick_moding_list: [1] },
      pageSize: 50,
      maxPages: 20,
      // 建了超过这么多天的拣选单不显示。2026-12-07 在真 WMS 上看到：这组筛选会带回十几张 34 天到一年多以前的老单
      // （停在已拣选 / 复核中没人管），不是现在在作业的。0 = 不按天数藏
      maxAgeDays: 7,
    },
    task: {
      apiPath: '/api/v1/supply_chain_wms/pc/base/task/list_task_batch',
      pickTypes: ['pick'], // 拣选任务：按拣选单号查，带拣选员、已拣 / 应拣件数
      recheckTypes: ['package_recheck'], // 包裹复核任务：按包裹号查，一个包裹一条，带复核员和开始、完成时间
      batchSize: 50, // 拣选任务一次查多少张拣选单
      // 复核任务一次查多少个包裹。一张拣选单的复核任务是拣完那一秒一次建齐的，而这个接口同一秒创建的任务翻页会漏，
      // 所以让一批正好是一页（每页最多 100），不翻页。2026-12-07 实测 149 个包裹号放一个请求也能查
      pkgBatch: 100,
      pageSize: 100, // 这个接口每页最多 100，传更大只回 10 条
      lookbackDays: 7, // 任务创建时间：7 天前 0 点 ~ 今天 23:59:59，与任务中心页面默认一致
      maxRepairCalls: 12, // 每批补漏最多再查几次
    },
    pkg: {
      // 交易发货单列表：按拣选单号反查名下的出库单。查一次两样都有了：各应出库日期有多少单（最晚出库时间在仓库时区的日历日，
      // 已取消的不数）、每张出库单的包裹号（pkg_no，复核中的拣选单靠它查复核任务）。
      // 这个接口自动请求多了 WMS 会要求滑块验证（见下面的 verifyCodes），所以一张拣选单只查一次，结果记在油猴存储里；
      // 之后新取消的出库单不会自己扣掉，想更新某一张，点卡片上的「重查」
      // 反查下来一张出库单都没有的（可能只是出库单还没挂上）：隔这么久再查一次
      emptyRecheckMinutes: 60,
      apiPath: '/api/v1/supply_chain_wms/pc/outbound/list_consignment_outbound_order',
      pageSize: 500, // 这个接口每页最多 500
      maxPages: 20, // 接口只能翻到第 1 万条
      maxCalls: 60, // 一次刷新最多为它发多少个请求，没查完的下次刷新接着查
      // 「已取消」的出库单状态编码：600（2026-12-03 从 WMS 页面的字典里读到的）。除了这里列的，还会看出库单的 is_cancel 字段
      cancelStatus: [600],
    },
    // 交易发货单列表这个接口查多了 WMS 会要求滑块验证。三个看板、所有标签页共用一本账（记在页面的 localStorage 里）：
    // 最近 windowMinutes 分钟里一共查了多少（请求数、带回来的出库单行数），到了上限剩下的留到以后的刷新再查；
    // 被要求滑块验证之后，所有看板、所有标签页一起停 holdMinutes 这么久再自动试（连着被拦，一次比一次停得久）。
    // 这几个数是 2026-12-12 先估的（当天实测一口气查两千来行就会被拦），等账本攒几天数再校准
    gate: { windowMinutes: 10, maxCalls: 20, maxRows: 1500, holdMinutes: [20, 40, 80], logKeep: 3000 },
    review: {
      maxCalls: 80, // 一次刷新最多为复核任务发多少个请求，没查完的下次刷新接着查
    },
    gapMs: 800, // 两次请求之间的间隔
    maxCalls: 300, // 一次刷新最多发多少个请求，超过就停
    // 查包裹清单时 WMS 对某一张拣选单报错：记下来接着查别的。连着这么多张都报错就不再查（多半是接口本身有问题）
    failStreak: 3,
    errorRetryMinutes: 10, // 报过错的拣选单过这么久才重查
    pauseMinutes: 30, // 连着 failStreak 张都报错：这一项暂停这么久不查
    // WMS 要求做滑块验证时，接口只回这个编码、没有文字（{"code":10000}，50 毫秒就回）。2026-12-05、12-07 在真 WMS 上都遇到过：
    // 这时打开「交易发货单」页面，页面会弹出「请完成下列验证后继续」的拼图滑块，人拖完之后同样的请求又正常了。
    // 脚本在后台发请求，弹不出滑块，也不该替人过验证：遇到它就立刻停查这一项。
    // 反查出库单（交易发货单）那一项：所有看板一起停一段时间再自动试（见上面的 gate），人做完验证、把勾去掉再勾上可以马上接着查；
    // 拣选单 / 任务列表被要求验证：不自动重试，等人做完验证再点「刷新」
    verifyCodes: ['10000'],
    timeoutMs: 60000,
    // 卡片上的异常口径（用户 2026-12-09 定的），看板标卡片和定时播报用的是同一套。这里是默认值；页面上方可以改，改了记在这台电脑上。
    //   生产异常 = 卡片停在现在这个状态超过 blockHours 小时（卡片上「已 X」那个时间）
    //   UPH 异常 = 拣货或复核历时满 minMinutes 分钟、每小时做的件数低于设定值。
    //   UPH 一律按件算，不按单（用户 2026-12-09 定的）；单品单件的拣选单一单就是一件，数一样，只是说法和算的东西要对
    alert: {
      pickUph: 120, // 拣货：每小时拣的件数低于这个数就标红
      reviewUph: 80, // 复核：某个复核员每小时复核的件数低于这个数就标红
      blockHours: 2, // 停在一个状态超过这么多小时算生产异常
      minMinutes: 10, // 历时不到这么多分钟的不算 UPH
    },
    autoMinutes: [0, 1, 3, 5, 15], // 自动刷新可选的间隔，0 = 关（15 分钟这一档是用户 2026-12-11 要加的）
    bizType: 'FBT',
    fallbackCountry: 'US',
    fallbackTimeZone: 'America/New_York',
  };

  // ---------- 字典 ----------

  // 拣选单状态：300 已创建 / 303 待拣选 / 350 已分配 / 301 拣选中 / 302 已拣选 / 701 复核中。
  // 702 是复核完成（2026-12-07 从真数据推断：复核结束时间有值、名下出库单都已出库）
  const PICK_STATUS = { 300: '已创建', 303: '待拣选', 350: '已分配', 301: '拣选中', 302: '已拣选', 701: '复核中', 702: '复核完成', 600: '拣选取消' };
  // 拣选单状态 → 卡片状态；不在这里面的（比如 702）不上看板。
  // 还没开始拣的三种（已创建 / 待拣选 / 已分配）在看板上合成一种「待拣选」（用户 2026-12-07 定的）
  const SHOWN = { 300: 'waitpick', 303: 'waitpick', 350: 'waitpick', 301: 'picking', 302: 'picked', 701: 'reviewing' };
  const PRE_PICK = { 300: true, 303: true, 350: true };
  const TASK_STATUS = { 100: '已创建', 200: '待领取', 250: '已领取', 300: '处理中', 500: '已完成', 510: '异常完成' };
  const TASK_DONE = [500, 510];
  // 卡片的状态，按作业流程的先后排
  const STATUS = [
    { key: 'waitpick', text: '待拣选', since: '创建', desc: '还没开始拣（WMS 里拣选单是「已创建」「待拣选」或「已分配」）' },
    { key: 'picking', text: '拣选中', since: '开始拣选', desc: '正在拣：卡片上写已经拣了多少单' },
    { key: 'picked', text: '已拣选', since: '拣选完成', desc: '拣完了，还没开始复核' },
    { key: 'reviewing', text: '复核中', since: '开始复核', desc: '已经开始复核：已复核多少单、每个复核员复核了多少、第一个到最后一个包裹用了多久' },
  ];
  const STATUS_BY = {};
  STATUS.forEach((s, i) => { s.order = i; STATUS_BY[s.key] = s; });

  // ---------- 纯计算（不碰页面，Node 下可单独测） ----------

  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const two = (n) => String(n).padStart(2, '0');
  const doneSt = (st) => TASK_DONE.indexOf(num(st)) >= 0;
  const isDone = (t) => doneSt(t.status);
  const isStarted = (t) => num(t.status) >= 250; // 已领取、处理中、已完成都算开始了

  const tzFormatters = {};

  function tzParts(tz, sec) {
    if (!tzFormatters[tz]) {
      tzFormatters[tz] = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
      });
    }
    const parts = tzFormatters[tz].formatToParts(sec * 1000);
    const n = (type) => Number(parts.find((p) => p.type === type).value);
    return { y: n('year'), mo: n('month'), d: n('day'), h: n('hour'), mi: n('minute'), s: n('second') };
  }

  function tzOffset(tz, sec) {
    const p = tzParts(tz, sec);
    return Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi, p.s) / 1000 - sec;
  }

  // 仓库时区「N 天前 0 点」的时间戳；跨夏令时切换也按当地日历日算
  function dayStart(tz, nowSec, daysAgo) {
    const p = tzParts(tz, nowSec);
    const local = Date.UTC(p.y, p.mo - 1, p.d - daysAgo) / 1000;
    let guess = local - tzOffset(tz, nowSec);
    guess = local - tzOffset(tz, guess);
    return guess;
  }

  function taskWindow(tz, nowSec) {
    return { start_time: dayStart(tz, nowSec, CONFIG.task.lookbackDays), end_time: dayStart(tz, nowSec, -1) - 1 };
  }

  function fmtTime(sec, tz) {
    if (!num(sec)) return '';
    const p = tzParts(tz, num(sec));
    return two(p.mo) + '-' + two(p.d) + ' ' + two(p.h) + ':' + two(p.mi);
  }

  function fmtClock(sec, tz) {
    if (!num(sec)) return '';
    const p = tzParts(tz, num(sec));
    return two(p.h) + ':' + two(p.mi) + ':' + two(p.s);
  }

  // 仓库时区的日历日，带年份
  function dayKey(sec, tz) {
    if (!num(sec)) return '';
    const p = tzParts(tz, num(sec));
    return p.y + '-' + two(p.mo) + '-' + two(p.d);
  }

  // 今天的只写「时:分」，不是今天的带上日期
  function fmtShort(sec, tz, today) {
    if (!num(sec)) return '';
    const p = tzParts(tz, num(sec));
    const hm = two(p.h) + ':' + two(p.mi);
    return today && dayKey(sec, tz) === today ? hm : two(p.mo) + '-' + two(p.d) + ' ' + hm;
  }

  function durText(sec) {
    const s = Math.max(0, Math.floor(num(sec)));
    if (s < 60) return s + ' 秒';
    const m = Math.floor(s / 60);
    if (m < 60) return m + ' 分钟';
    const h = Math.floor(m / 60);
    if (h < 48) return h + ' 小时 ' + (m % 60) + ' 分';
    return Math.floor(h / 24) + ' 天 ' + (h % 24) + ' 小时';
  }

  const touchTs = (t) => Math.max(num(t.create_time), num(t.fetch_time), num(t.start_time), num(t.finish_time));

  // 出库单算不算已取消：is_cancel 字段为真，或者状态编码在「已取消」的编码里
  function isCancelled(o, cancelCodes) {
    if (o.is_cancel === true || o.is_cancel === 1 || o.is_cancel === 'true') return true;
    return !!cancelCodes && cancelCodes.has(num(o.outbound_status));
  }

  // 一张拣选单名下的出库单 → 要复核的包裹号。已取消的出库单不算，只记个数
  function pkgList(orders, cancelCodes) {
    const pkgs = [];
    const seen = new Set();
    let cancelled = 0;
    let noPkg = 0;
    (orders || []).forEach((o) => {
      if (isCancelled(o, cancelCodes)) { cancelled++; return; }
      const no = String(o.pkg_no || '').trim();
      if (!no) { noPkg++; return; }
      if (seen.has(no)) return;
      seen.add(no);
      pkgs.push(no);
    });
    return { pkgs, cancelled, noPkg, rows: (orders || []).length };
  }

  // 一张拣选单名下的出库单 → 各应出库日期有多少张（已取消的不数，单独记个数）。
  // 应出库时间 = 出库单的最晚出库时间 latest_ob_time（用户 2026-12-01 定的），按仓库时区的日历日数
  function dueSummary(orders, tz, cancelCodes) {
    const days = new Map();
    let total = 0;
    let cancelled = 0;
    let noDate = 0;
    (orders || []).forEach((o) => {
      if (isCancelled(o, cancelCodes)) { cancelled++; return; }
      total++;
      const k = dayKey(o.latest_ob_time, tz);
      if (!k) { noDate++; return; }
      days.set(k, (days.get(k) || 0) + 1);
    });
    return {
      days: Array.from(days.entries()).sort((a, b) => (a[0] < b[0] ? -1 : 1)).map((e) => ({ day: e[0], n: e[1] })),
      total, cancelled, noDate,
      rows: (orders || []).length, // 接口返回了多少张出库单（含已取消的）
    };
  }

  // 一张卡片上有哪些应出库日期（已取消的出库单不算）。一个都没有 = 还没查 / 没查到 / 出库单全取消了或没有应出库时间，归到「未查到」
  const DUE_NONE = 'none';
  function dueKeys(c) {
    const days = c.due && c.due.days ? c.due.days.map((x) => x.day) : [];
    return days.length ? days : [DUE_NONE];
  }

  // 复核任务只留用得上的几项：包裹号、复核员、状态、开始时间（领取时间差不多就是开始）、完成时间、件数
  // （q：任务上的实际件数，没写就看应做件数，再没有按 1 件——单品单件一个包裹就是一件。复核的 UPH 按它算）
  const lite = (t) => ({
    pkg: String(t.releated_order_no || ''), op: String(t.operator || '').trim(), st: num(t.status),
    s: num(t.start_time) || num(t.fetch_time), f: num(t.finish_time), tb: String(t.task_batch_no || ''),
    q: num(t.actual_qty) || num(t.expected_qty) || 1,
  });

  // 一个包裹万一有不止一条复核任务：已完成的优先，其次已领取的，再其次时间最新的
  function bestByPkg(tasks) {
    const best = new Map();
    const rank = (x) => (doneSt(x.st) ? 2 : (x.st >= 250 ? 1 : 0));
    (tasks || []).forEach((t) => {
      const x = lite(t);
      if (!x.pkg) return;
      const old = best.get(x.pkg);
      if (!old || rank(x) > rank(old) || (rank(x) === rank(old) && Math.max(x.s, x.f) > Math.max(old.s, old.f))) best.set(x.pkg, x);
    });
    return best;
  }

  // 一张复核中的拣选单：已复核多少、每个复核员复核了多少、第一个到最后一个包裹用了多久。
  // info：包裹清单（pkgList 的结果）；done：包裹号 → 已完成的复核任务；live：包裹号 → 还没完成的复核任务（最近一次查到的）；
  // queried：这张单的复核任务查过没有
  // 时长（用户 2026-12-07 定的）：第一个包裹开始复核 → 最后一个已复核包裹完成；整张拣选单算一个，每个复核员各算一个
  function reviewSummary(info, done, live, nowSec, queried) {
    const people = new Map();
    let reviewed = 0;
    let first = 0;
    let last = 0;
    let doing = 0;
    let noTask = 0;
    let abnormal = 0;
    info.pkgs.forEach((pkg) => {
      const t = (done && done.get(pkg)) || (live && live.get(pkg));
      if (!t) { noTask++; return; }
      if (!doneSt(t.st)) { if (t.st >= 250) doing++; return; }
      reviewed++;
      if (t.st === 510) abnormal++;
      const s = t.s || t.f;
      const f = t.f || t.s;
      if (s && (!first || s < first)) first = s;
      if (f > last) last = f;
      const name = t.op || '（没记复核员）';
      let p = people.get(name);
      if (!p) { p = { name, n: 0, q: 0, first: 0, last: 0 }; people.set(name, p); }
      p.n++; // 复核了几单（几个包裹）
      p.q += t.q || 1; // 复核了几件
      if (s && (!p.first || s < p.first)) p.first = s;
      if (f > p.last) p.last = f;
    });
    const list = Array.from(people.values())
      .map((p) => Object.assign(p, { span: p.first && p.last ? Math.max(0, p.last - p.first) : 0 }))
      .sort((a, b) => b.n - a.n || (a.first || Infinity) - (b.first || Infinity) || a.name.localeCompare(b.name));
    const total = info.pkgs.length;
    return {
      total, reviewed, left: Math.max(0, total - reviewed), doing, abnormal,
      // 查过复核任务之后还是没有任务的包裹数；没查过时不算数
      noTask: queried ? noTask : 0,
      cancelled: num(info.cancelled), noPkg: num(info.noPkg), rows: num(info.rows),
      first, last, span: first && last ? Math.max(0, last - first) : 0,
      sinceLast: last ? Math.max(0, nowSec - last) : 0,
      people: list, at: num(info.at), queried: !!queried,
    };
  }

  // ctx：{ due: 各应出库日期的出库单数, pkg: 包裹清单, done, live, revAt }；后四个只有复核中的拣选单才用得上
  function buildCard(p, tasks, nowSec, tz, ctx) {
    const pickStatus = num(p.pick_order_status);
    const status = SHOWN[pickStatus];
    const pre = !!PRE_PICK[pickStatus];
    const finished = status === 'picked' || status === 'reviewing'; // 拣完了
    const orders = num(p.outbound_order_num);
    const pickTs = (tasks || []).filter((t) => t.task_type === 'pick');
    const started = pickTs.filter(isStarted);
    const minOf = (list, f) => list.reduce((m, t) => { const v = f(t); return v && (!m || v < m) ? v : m; }, 0);

    const containers = [];
    const addCode = (c) => { const s = String(c || '').trim(); if (s && containers.indexOf(s) < 0) containers.push(s); };
    String(p.pick_container || '').split(',').forEach(addCode);
    started.forEach((t) => addCode(t.container_code));

    // 拣选员：已领取的拣选任务上的操作人（没人领取的任务上那个名字是下发任务的人，不算）；没查拣选任务时用拣选单上的操作人
    const pickers = [];
    const addName = (v) => { const s = String(v || '').trim(); if (s && pickers.indexOf(s) < 0) pickers.push(s); };
    started.forEach((t) => addName(t.operator));
    if (!pickers.length && !pre) (Array.isArray(p.operator_list) && p.operator_list.length ? p.operator_list : [p.operator]).forEach(addName);

    // 拣选的起点是拣选开始时间，不是领取时间（用户 2026-12-09 定的）。先看拣选单上的开始拣选时间——
    // 12-01 存档里 53 张拣选单的这个时间都等于名下拣选任务里最早的 start_time，没有一张等于领取时间；
    // 拣选单上没有就看拣选任务自己的 start_time（几条任务取最早的）。任务只是领了、还没开始拣的不算开始：
    // 存档里领取到开始拣选中位数差 5 分钟，最长差 4 个多小时
    const pickStart = pre ? 0 : (num(p.pick_start_time) || minOf(pickTs, (t) => num(t.start_time)));
    // 领了还没开始拣的（已领取未开始）：记下最早的领取时间，卡片上写从领取到现在已经多久没开始（用户 2026-12-09 要的）。
    // 这段时间不算拣选用时，也不算进 UPH
    const pickClaimed = pre || pickStart ? 0 : minOf(started, (t) => num(t.fetch_time));
    const claimedSec = pickClaimed ? Math.max(0, nowSec - pickClaimed) : 0;
    const pickEnd = finished ? num(p.pick_end_time) : 0;
    // 已拣多少单：单品单件的拣选单一件就是一单。拣完的看拣选单上的实拣件数；还在拣的看拣选任务的已拣件数，没查到任务再看拣选单
    let picked;
    if (finished) picked = num(p.pick_item_num) || orders;
    else if (pickTs.length) picked = pickTs.reduce((n, t) => n + num(t.actual_qty), 0);
    else picked = num(p.pick_item_num);
    if (pre && !started.length) picked = 0;
    const pickSec = pickStart ? Math.max(0, (finished ? (pickEnd || pickStart) : nowSec) - pickStart) : 0;

    const review = status === 'reviewing' && ctx && ctx.pkg ? reviewSummary(ctx.pkg, ctx.done, ctx.live, nowSec, !!ctx.revAt) : null;
    const reviewStart = status === 'reviewing' ? (num(p.review_start_time) || (review ? review.first : 0)) : 0;

    // 进入现在这个状态的时间，用来算「已经多久了」。还没开始拣的：什么时候变成现在这个状态查不到，从创建时间算
    let since;
    if (pre) since = num(p.create_time);
    else if (status === 'picking') since = pickStart;
    else if (status === 'picked') since = pickEnd;
    else since = reviewStart;

    return {
      pickNo: String(p.pick_order_no),
      status,
      statusText: STATUS_BY[status].text,
      sinceText: STATUS_BY[status].since,
      pickStatus,
      wmsText: PICK_STATUS[pickStatus] || String(pickStatus), // WMS 里原本的状态名
      prePick: pre,
      created: num(p.create_time),
      orders,
      pkgNum: num(p.pkg_num),
      wave: p.wave_order_no || '',
      containers,
      pickers,
      picked,
      pickTasks: pickTs.length,
      pickIdle: pickTs.filter((t) => !isStarted(t)).length,
      pickStart, pickEnd, pickSec, pickClaimed, claimedSec,
      reviewStart,
      review,
      // 各应出库日期的出库单数：{ days: [{ day, n }], total, cancelled, noDate, rows, at }，还没查到时是 null
      due: (ctx && ctx.due) || null,
      since,
      waited: since ? Math.max(0, nowSec - since) : 0,
    };
  }

  // picks：拣选单列表的原始记录；tasks：拣选任务；maps：{ due, pkg, rev, live, revAt }，都是「拣选单号 → …」
  function buildBoard(picks, tasks, nowSec, tz, maps) {
    const m = maps || {};
    const byPick = new Map();
    (tasks || []).forEach((t) => {
      if (!byPick.has(t.releated_order_no)) byPick.set(t.releated_order_no, []);
      byPick.get(t.releated_order_no).push(t);
    });
    const cut = CONFIG.pick.maxAgeDays > 0 ? nowSec - CONFIG.pick.maxAgeDays * 86400 : 0;
    const cards = [];
    const old = []; // 建了太久的老单：不显示，只记个数
    const gone = []; // 接口带回来、但状态不在看板范围里的（比如复核完成）
    (picks || []).forEach((p) => {
      const no = String(p.pick_order_no);
      const st = num(p.pick_order_status);
      if (!SHOWN[st]) { gone.push({ pickNo: no, statusText: PICK_STATUS[st] || String(st) }); return; }
      const created = num(p.create_time);
      if (cut && created && created < cut) { old.push({ pickNo: no, statusText: PICK_STATUS[st], created, orders: num(p.outbound_order_num) }); return; }
      const get = (map) => (map && map.get ? map.get(no) : undefined);
      cards.push(buildCard(p, byPick.get(no) || [], nowSec, tz, { due: get(m.due), pkg: get(m.pkg), done: get(m.rev), live: get(m.live), revAt: get(m.revAt) }));
    });
    // 同一状态里等得最久的排前面，没有时间的排最后
    cards.sort((a, b) => STATUS_BY[a.status].order - STATUS_BY[b.status].order ||
      (a.since || Infinity) - (b.since || Infinity) || a.pickNo.localeCompare(b.pickNo));
    const counts = {};
    const orderSum = {};
    STATUS.forEach((s) => { counts[s.key] = 0; orderSum[s.key] = 0; });
    cards.forEach((c) => { counts[c.status]++; orderSum[c.status] += c.orders; });
    return { cards, old, gone, counts, orderSum, total: cards.length, orders: cards.reduce((n, c) => n + c.orders, 0), nowSec, tz };
  }

  // 卡片过不过筛选：状态（没选 = 全部）、应出库日期（没选 = 全部；选了几个就看包含其中任意一个的）、搜索（拣选单号 / 容器号 / 拣选员 / 复核员）
  function cardVisible(c, f) {
    if (f.status && f.status.size && !f.status.has(c.status)) return false;
    if (f.due && f.due.size && !dueKeys(c).some((k) => f.due.has(k))) return false;
    const q = String(f.q || '').trim().toLowerCase();
    if (!q) return true;
    const has = (v) => String(v).toLowerCase().indexOf(q) >= 0;
    return has(c.pickNo) || c.containers.some(has) || c.pickers.some(has) || (!!c.review && c.review.people.some((x) => has(x.name)));
  }

  // 拣选单列表：一页一页拉到完。接口没给总页数时，这一页拉满了就再翻一页
  async function collectPicks(fetchPage, onProgress) {
    const size = CONFIG.pick.pageSize;
    const map = new Map();
    let pages = 1;
    let total = 0;
    let page = 1;
    for (; page <= pages && page <= CONFIG.pick.maxPages; page++) {
      if (onProgress) onProgress('拣选单 第 ' + page + ' / ' + pages + ' 页');
      const data = await fetchPage(Object.assign({}, CONFIG.pick.filter, { pagination: { page, size } }));
      const list = data.order_list || [];
      list.forEach((o) => map.set(o.pick_order_no, o));
      const pg = data.pagination || {};
      total = num(pg.total) || total;
      const known = num(pg.total_page) || (total ? Math.ceil(total / size) : 0);
      pages = known || (list.length >= size ? page + 1 : page);
      if (!list.length) break;
    }
    return { list: Array.from(map.values()), total: total || map.size, truncated: page <= pages && page > CONFIG.pick.maxPages };
  }

  // 任务列表翻页时同一秒创建的任务会在页间错位：有重复就说明有漏的。返回重复任务的创建时间，拿去定点补查
  function tieTimes(pages) {
    const seen = new Set();
    const ties = new Set();
    pages.forEach((list) => list.forEach((t) => {
      if (seen.has(t.task_batch_no)) ties.add(num(t.create_time));
      else seen.add(t.task_batch_no);
    }));
    return Array.from(ties).filter(Boolean).sort((a, b) => b - a);
  }

  // 这些单号（拣选单号或包裹号）名下的任务，types 是任务类型，batchSize 是一个请求放多少个单号
  async function collectTasks(fetchPage, nos, win, onProgress, types, label, batchSize) {
    const wanted = new Set(nos);
    const taskMap = new Map();
    let missing = 0;
    const size = Math.max(1, batchSize || CONFIG.task.batchSize);
    const batches = Math.ceil(nos.length / size);
    for (let i = 0; i < nos.length; i += size) {
      const chunk = nos.slice(i, i + size);
      const which = (label || '任务') + ' 第 ' + (Math.floor(i / size) + 1) + ' / ' + batches + ' 批 ';
      const cond = (range) => ({ releated_order_no_list: chunk, create_time_range: range, task_type_list: types });
      const pages = [];
      const batch = new Map();
      let pagesTotal = 1;
      let expect = 0;
      for (let p = 1; p <= pagesTotal; p++) {
        if (onProgress) onProgress(which + '第 ' + p + ' / ' + pagesTotal + ' 页');
        const data = await fetchPage({ cond: cond(win), pagination: { page: p, size: CONFIG.task.pageSize } });
        const list = data.task_batch_list || [];
        const pg = data.pagination || {};
        expect = num(pg.total);
        pagesTotal = Math.max(1, num(pg.total_page));
        pages.push(list);
        list.forEach((t) => batch.set(t.task_batch_no, t));
      }
      // 有重复就有漏：按重复任务的创建时间开小窗口补查
      if (batch.size < expect) {
        const ties = tieTimes(pages).slice(0, CONFIG.task.maxRepairCalls);
        for (let k = 0; k < ties.length && batch.size < expect; k++) {
          if (onProgress) onProgress(which + '补漏 ' + (k + 1) + ' / ' + ties.length);
          const data = await fetchPage({ cond: cond({ start_time: ties[k] - 1, end_time: ties[k] + 1 }), pagination: { page: 1, size: CONFIG.task.pageSize } });
          (data.task_batch_list || []).forEach((t) => batch.set(t.task_batch_no, t));
        }
      }
      // 还不够：多半是翻页期间又新建了任务，新任务排在最前面，重拉第一页补上
      if (batch.size < expect) {
        if (onProgress) onProgress(which + '补最新一页');
        const data = await fetchPage({ cond: cond(win), pagination: { page: 1, size: CONFIG.task.pageSize } });
        (data.task_batch_list || []).forEach((t) => batch.set(t.task_batch_no, t));
        expect = num((data.pagination || {}).total) || expect;
      }
      missing += Math.max(0, expect - batch.size);
      batch.forEach((t, k) => { if (wanted.has(t.releated_order_no)) taskMap.set(k, t); });
    }
    return { tasks: Array.from(taskMap.values()), missing };
  }

  // 按拣选单号反查名下的出库单，翻页拉完。这个接口一次只认一个拣选单号（把两个单号用逗号拼起来查，真 WMS 返回 0 条）
  async function collectOrders(fetchPage, pickNo) {
    const size = CONFIG.pkg.pageSize;
    const seen = new Set();
    const list = [];
    let pages = 1;
    let total = 0;
    let calls = 0;
    for (let page = 1; page <= pages && page <= CONFIG.pkg.maxPages; page++) {
      const data = await fetchPage({ pick_order_codes: pickNo, pagination: { page, size } });
      calls++;
      const rows = (data.data && data.data.list) || data.list || [];
      const pg = data.pagination || {};
      total = num(pg.total) || total;
      const known = num(pg.total_page) || (total ? Math.ceil(total / size) : 0);
      pages = known || (rows.length >= size ? page + 1 : page);
      rows.forEach((o) => {
        // 翻页期间有单变动时同一张单可能出现两次，按出库单号去重
        const key = o.consignment_order_no || (page + ':' + seen.size);
        if (seen.has(key)) return;
        seen.add(key);
        list.push(o);
      });
      if (!rows.length) break;
    }
    return { list, calls, total: total || seen.size, complete: seen.size >= total };
  }

  // ---------- 卡片上的异常（看板标卡片、定时播报都用这一套） ----------

  // 历时满 minMinutes 分钟才算每小时做多少；不到的返回 null（不算）
  function uphOf(qty, sec, minMinutes) {
    return sec > 0 && sec >= minMinutes * 60 ? qty / (sec / 3600) : null;
  }

  // 一张卡片上的异常。口径是用户 2026-12-09 定的，数在 a 里（CONFIG.alert 是默认值，页面上方可以改）：
  //   生产异常 prod = 卡片停在现在这个状态超过 a.blockHours 小时
  //   UPH 异常 = 拣货（整张拣选单：已拣件数 ÷ 拣选用时）或复核（每个复核员：复核件数 ÷ 他第一个到最后一个包裹的时长）低于设定值
  // 返回 { prod, pick: { uph, low } 或 null, people: 复核员名 → { uph, low }, uph: 有没有哪一项偏低 }
  function cardFlags(c, a) {
    const pu = uphOf(c.picked, c.pickSec, a.minMinutes);
    const pick = pu == null ? null : { uph: pu, low: pu < a.pickUph };
    const people = new Map();
    ((c.review && c.review.people) || []).forEach((p) => {
      const u = uphOf(p.q == null ? p.n : p.q, p.span, a.minMinutes);
      if (u != null) people.set(p.name, { uph: u, low: u < a.reviewUph });
    });
    let low = !!(pick && pick.low);
    people.forEach((x) => { if (x.low) low = true; });
    return { prod: c.waited > a.blockHours * 3600, pick, people, uph: low };
  }

  // 看板上的卡片 → 现在有哪些异常，给定时播报用。每条：{ key, type, pickNo, text }
  //   key：固定编号，同一件事每一轮算出来都一样，播报程序靠它认出「上一轮报过了」
  //   type：'prod' 生产异常 / 'uph' UPH 异常
  function buildAlerts(cards, nowSec, a) {
    const out = [];
    (cards || []).forEach((c) => {
      const f = cardFlags(c, a);
      const add = (type, code, text, who) => out.push({ key: type + '|' + code + '|' + c.pickNo + (who ? '|' + who : ''), type, pickNo: c.pickNo,
        text: c.pickNo + '（' + c.orders + ' 单）' + text });
      const who = c.pickers.length ? '，拣选员 ' + c.pickers.join('、') : '';
      if (f.prod) {
        let more = '';
        if (c.status === 'picking') more = '，已拣 ' + c.picked + ' 单' + who;
        if (c.status === 'reviewing' && c.review) more = '，复核到 ' + c.review.reviewed + ' / ' + c.review.total + ' 单';
        add('prod', c.status, c.statusText + '已 ' + durText(c.waited) + '（超过 ' + a.blockHours + ' 小时）' + more);
      }
      if (f.pick && f.pick.low) add('uph', 'pick', '拣货 ' + durText(c.pickSec) + ' 拣了 ' + c.picked + ' 件，每小时 ' + Math.round(f.pick.uph) + ' 件（低于 ' + a.pickUph + '）' + who);
      ((c.review && c.review.people) || []).forEach((p) => {
        const x = f.people.get(p.name);
        if (x && x.low) add('uph', 'review', '复核员 ' + p.name + ' ' + durText(p.span) + ' 复核 ' + (p.q == null ? p.n : p.q) + ' 件，每小时 ' + Math.round(x.uph) + ' 件（低于 ' + a.reviewUph + '）', p.name);
      });
    });
    return out;
  }

  // ---------- 交易发货单接口的公用账本（合流 / 一单多复核 / 一单一三个看板脚本里这一段是一样的） ----------
  // log：最近发过的请求，每条 [时间, 带回来几行, 哪个看板, 是不是被要求滑块验证（1 / 0）]
  // hold：被要求滑块验证之后，所有看板、所有标签页一起停到这个时间；level：连着被拦了几次
  const BOARD_ID = 'single';
  const GATE_KEY = 'ttpBoardsConsignmentGate';
  const gate = {
    read() {
      let v = {};
      try { v = JSON.parse(localStorage.getItem(GATE_KEY) || '{}') || {}; } catch (e) { /* 读不到就当没记过 */ }
      return { log: Array.isArray(v.log) ? v.log : [], hold: num(v.hold), level: num(v.level) };
    },
    write(v) { try { localStorage.setItem(GATE_KEY, JSON.stringify(v)); } catch (e) { /* 存不了就算了，只是别的标签页不知道 */ } },
    // 整个看板刷新时，现在还能不能接着查这个接口。返回 { ok, why: 'hold' 被拦过先停着 / 'budget' 这一阵查得够多了, until: 到什么时候（毫秒） }
    room() {
      const g = CONFIG.gate;
      const v = gate.read();
      const now = Date.now();
      if (v.hold > now) return { ok: false, why: 'hold', until: v.hold };
      const from = now - g.windowMinutes * 60000;
      const recent = v.log.filter((x) => num(x[0]) >= from && !num(x[3]));
      const rows = recent.reduce((n, x) => n + num(x[1]), 0);
      if (recent.length >= g.maxCalls || rows >= g.maxRows) return { ok: false, why: 'budget', until: (recent.length ? num(recent[0][0]) : now) + g.windowMinutes * 60000 };
      return { ok: true, why: '', until: 0 };
    },
    // 每发一个请求记一笔。rows：带回来几行；blocked：这一个被要求滑块验证；byHand：是人在卡片上点的（不是整个看板刷新带出来的）
    note(rows, blocked, byHand) {
      const g = CONFIG.gate;
      const v = gate.read();
      const now = Date.now();
      v.log.push([now, blocked ? 0 : num(rows), BOARD_ID, blocked ? 1 : 0]);
      if (v.log.length > g.logKeep) v.log = v.log.slice(-g.logKeep);
      if (blocked) {
        // 已经在停查的时候又被拦（人在卡片上点的，或者别的标签页同时撞上的）：不加码，照原来记的时间停
        if (!(v.hold > now)) {
          v.level = Math.min(v.level + 1, g.holdMinutes.length);
          v.hold = now + g.holdMinutes[v.level - 1] * 60000;
        }
      } else if (byHand || (v.hold && v.hold <= now)) {
        // 人点的那一下查成了，或者停够了之后又查成了：接口是通的，不用再停
        v.hold = 0;
        v.level = 0;
      }
      gate.write(v);
    },
    // 人做完滑块验证、把勾去掉再勾上：不用再等
    clear() { const v = gate.read(); v.hold = 0; v.level = 0; gate.write(v); },
  };

  if (!IN_PAGE) {
    module.exports = { gate, buildAlerts, cardFlags, uphOf, CONFIG, STATUS, SHOWN, PICK_STATUS, buildBoard, buildCard, cardVisible, collectPicks, collectTasks, collectOrders,
      pkgList, dueSummary, dueKeys, DUE_NONE, bestByPkg, reviewSummary, isCancelled, lite, dayKey, taskWindow, fmtTime, fmtShort, durText, tieTimes };
    return;
  }

  // ---------- 页面环境 ----------

  function stored(key) {
    let raw = null;
    try {
      raw = sessionStorage.getItem(key);
      if (raw == null) raw = localStorage.getItem(key);
    } catch (e) { /* 存储不可用时按没有处理 */ }
    if (raw == null) return '';
    try {
      const parsed = JSON.parse(raw);
      return typeof parsed === 'string' ? parsed : String(raw);
    } catch (e) {
      return String(raw);
    }
  }

  function warehouseTz() {
    const tz = stored('WAREHOUSE_TIMEZONE_IDENTIFIER') || CONFIG.fallbackTimeZone;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch (e) { return CONFIG.fallbackTimeZone; }
  }

  function warehouseCountry() {
    try {
      const raw = sessionStorage.getItem('LS_USER') || localStorage.getItem('LS_USER') || '';
      const m = raw.match(/"warehouseCountry"\s*:\s*"([A-Z]{2})"/);
      if (m) return m[1];
    } catch (e) { /* 读不到就用默认国家 */ }
    return CONFIG.fallbackCountry;
  }

  // 哪些出库单状态编码算「已取消」：脚本顶部列的 + 页面多语言字典（存在 localStorage 里）中名字带「取消」的出库单状态。
  // 认不出来也不要紧，脚本顶部列的编码和出库单自己的 is_cancel 字段照样管用
  let cancelCodesCache = null;
  function cancelStatusCodes() {
    if (cancelCodesCache) return cancelCodesCache;
    const codes = new Set(CONFIG.pkg.cancelStatus);
    const isCancelName = (text) => /取消|cancel/i.test(String(text || ''));
    let found = false;
    try {
      const inJson = /wms_outbound_status_(\d+)\\*"\s*:\s*\\*"([^"\\]*)/g;
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i) || '';
        const val = localStorage.getItem(key) || '';
        const m = /wms_outbound_status_(\d+)$/.exec(key);
        if (m) { found = true; if (isCancelName(val)) codes.add(Number(m[1])); }
        if (val.indexOf('wms_outbound_status_') < 0) continue;
        let hit;
        inJson.lastIndex = 0;
        while ((hit = inJson.exec(val))) { found = true; if (isCancelName(hit[2])) codes.add(Number(hit[1])); }
      }
    } catch (e) { /* 读不了存储就只靠 is_cancel 和脚本顶部列的编码 */ }
    // 字典还没加载出来时先不记住，下次再读一遍
    if (found) cancelCodesCache = codes;
    return codes;
  }

  // ---------- WMS 查询 ----------

  function fail(code, detail) {
    const err = new Error(code);
    err.code = code;
    err.detail = detail || '';
    return err;
  }

  function wmsPost(path, body, extraHeaders) {
    const whCode = stored('WAREHOUSE_CODE');
    if (!/^\d+$/.test(whCode)) return Promise.reject(fail('NO_WAREHOUSE'));
    const headers = Object.assign({
      'accept': 'application/json, text/plain, */*',
      'call-client-type': '1',
      'client-time': String(Math.floor(Date.now() / 1000)),
      'content-type': 'application/json;charset=UTF-8',
      'language': document.documentElement.lang || 'zh',
      'rpc-persist-lane-c-whbiztype': CONFIG.bizType,
      'rpc-persist-lane-c-whcode': whCode,
      'rpc-persist-lane-c-whcountry': warehouseCountry(),
      'rpc-persist-lane-c-whdomain': location.host,
      'tz-name': warehouseTz(),
      'x-referer': location.href,
    }, extraHeaders);
    return new Promise((resolve, reject) => {
      // 必须用页面自己的 XMLHttpRequest：WMS 的安全组件挂在它上面，会自动补签名参数
      const xhr = new PAGE.XMLHttpRequest();
      xhr.open('POST', path);
      Object.keys(headers).forEach((k) => xhr.setRequestHeader(k, headers[k]));
      xhr.timeout = CONFIG.timeoutMs;
      xhr.onload = () => {
        let json = null;
        try { json = JSON.parse(xhr.responseText); } catch (e) { /* 登录失效时返回的是登录页 */ }
        if (xhr.status !== 200) return reject(fail('HTTP', String(xhr.status)));
        if (!json) return reject(fail('PARSE'));
        if (String(json.code) !== '0') {
          // 有的错误只有编码没有文字：把 WMS 的原话、编码、日志号都带上，原始返回留一份备查
          const text = String(json.msg || json.message || json.err_msg || json.error_msg || '').trim();
          let logId = String(json.log_id || json.logid || json.logId || '');
          try { logId = logId || xhr.getResponseHeader('x-tt-logid') || ''; } catch (e) { /* 读不到响应头就算了 */ }
          const err = fail('API', (text ? text + '（编码 ' + json.code + '）' : '编码 ' + json.code + '，WMS 没给文字说明') + (logId ? '，日志号 ' + logId : ''));
          err.apiCode = String(json.code);
          // 只有编码、没有文字，编码又在 verifyCodes 里：WMS 在要求做滑块验证
          err.verify = !text && CONFIG.verifyCodes.indexOf(String(json.code)) >= 0;
          err.path = String(path).split('/').pop();
          err.raw = String(xhr.responseText || '').slice(0, 800);
          return reject(err);
        }
        resolve(json.data || {});
      };
      xhr.onerror = () => reject(fail('NETWORK'));
      xhr.ontimeout = () => reject(fail('TIMEOUT'));
      xhr.send(JSON.stringify(body));
    });
  }

  // 页面在后台时，页面自己的定时器会被浏览器压慢（每次至少 1 秒，后台超过 5 分钟后一分钟才醒一次），两次请求之间的等待会被拖得很长；
  // Worker 里的定时器不受这个限制。看板收起着也自动刷新之后（用户 2026-12-10 要的），页面在后台时刷新是常事：
  // 页面在前台就用普通定时器，在后台就交给 Worker 计时；Worker 建不起来、没回话，就还是靠普通定时器。
  // 定时播报来读卡片的那一趟会把它自己的 Worker 计时借给看板（__ttpBoards.sleep），有它就用它
  const bgSleep = (() => {
    let worker = null;
    let tried = false;
    let seq = 0;
    const waiting = new Map();
    return (ms) => new Promise((resolve) => {
      if (!tried) {
        tried = true;
        try {
          const src = 'onmessage=function(e){var d=e.data;setTimeout(function(){postMessage(d.id);},d.ms);};';
          worker = new Worker(URL.createObjectURL(new Blob([src], { type: 'text/javascript' })));
          worker.onmessage = (e) => { const fn = waiting.get(e.data); if (fn) fn(); };
          worker.onerror = () => { worker = null; };
        } catch (e) { worker = null; }
      }
      const id = ++seq;
      let done = false;
      const finish = () => { if (done) return; done = true; waiting.delete(id); clearTimeout(backup); resolve(); };
      // 后手：Worker 没回话时靠页面自己的定时器，晚 2 秒
      const backup = setTimeout(finish, ms + (worker ? 2000 : 0));
      if (worker) { waiting.set(id, finish); worker.postMessage({ id, ms }); }
    });
  })();
  const sleep = (ms) => {
    const w = PAGE && PAGE.__ttpBoards;
    if (w && typeof w.sleep === 'function') return w.sleep(ms);
    return document.hidden && CONFIG.bgWorker !== false ? bgSleep(ms) : new Promise((r) => setTimeout(r, ms));
  };

  // 一轮刷新里的 WMS 请求都走这里：一次只发一个、两次之间留间隔、能中途停、有总数上限
  function caller(run) {
    run.calls = 0;
    return async (path, body, headers) => {
      if (run.cancelled) throw fail('CANCELLED');
      if (run.calls >= CONFIG.maxCalls) throw fail('TOO_MANY', String(CONFIG.maxCalls));
      if (run.calls > 0) await sleep(CONFIG.gapMs);
      if (run.cancelled) throw fail('CANCELLED');
      run.calls++;
      return wmsPost(path, body, headers);
    };
  }

  // 向交易发货单列表发的请求都走这里，每一个都往公用账本上记一笔：查成了记带回来几行，被要求滑块验证记一次被拦，别的报错不记。
  // byHand：是人在卡片上点的（不是整个看板刷新带出来的）
  function pkgFetch(call, byHand) {
    return async (body) => {
      let data;
      try {
        data = await call(CONFIG.pkg.apiPath, body, { 'agw-js-conv': 'str' });
      } catch (err) {
        if (err && err.verify) gate.note(0, true);
        throw err;
      }
      gate.note(((data.data && data.data.list) || data.list || []).length, false, byHand);
      return data;
    };
  }

  // 反查出库单被要求滑块验证之后，这个标签页停到什么时候：跟着公用账本走，到点自动再试（账本存不了时自己按第一档算）
  function verifyUntil() {
    const hold = gate.read().hold;
    return hold > Date.now() ? hold : Date.now() + CONFIG.gate.holdMinutes[0] * 60000;
  }

  // 一次刷新的第一段：拣选单 → 正在拣的那些的拣选任务。复核明细在卡片出来之后再补
  async function runBoard(run, call, onProgress) {
    const tz = warehouseTz();
    const nowSec = Math.floor(Date.now() / 1000);
    const pk = await collectPicks((body) => call(CONFIG.pick.apiPath, body, { 'agw-js-conv': 'str' }), onProgress);
    // 只有「拣选中」的要看拣到第几单：查它们的拣选任务。老单不查
    const cut = CONFIG.pick.maxAgeDays > 0 ? nowSec - CONFIG.pick.maxAgeDays * 86400 : 0;
    const pickingNos = pk.list.filter((p) => SHOWN[num(p.pick_order_status)] === 'picking' && !(cut && num(p.create_time) && num(p.create_time) < cut))
      .map((p) => p.pick_order_no);
    let pt = { tasks: [], missing: 0, ok: true, reason: '' };
    if (pickingNos.length) {
      try {
        pt = Object.assign(await collectTasks((body) => call(CONFIG.task.apiPath, body), pickingNos, taskWindow(tz, nowSec), onProgress,
          CONFIG.task.pickTypes, '拣选任务', CONFIG.task.batchSize), { ok: true, reason: '' });
      } catch (err) {
        // WMS 要求滑块验证时整次刷新停下，不当成「拣选任务没查到」带过去
        if (err && (err.code === 'CANCELLED' || err.code === 'TOO_MANY' || err.verify)) throw err;
        pt = { tasks: [], missing: 0, ok: false, reason: errorText(err) };
      }
    }
    return { picks: pk.list, pickTruncated: pk.truncated, tasks: pt.tasks, taskMissing: pt.missing,
      pickTasks: { ok: pt.ok, reason: pt.reason, n: pt.tasks.length }, tz, whCode: stored('WAREHOUSE_CODE'), asOf: nowSec, warehouse: stored('WAREHOUSE_NAME') };
  }

  // ---------- 界面 ----------

  const UI_CSS = [
    ':host { all: initial; }',
    '* { box-sizing: border-box; font-family: "Segoe UI", "Microsoft YaHei", Arial, sans-serif; }',
    // 平时只露出一条窄边，鼠标移上去才整条滑出，不挡 WMS 表格右侧的操作列
    '.tab { position: fixed; right: 0; top: 10%; z-index: 2147483000; writing-mode: vertical-rl; padding: 14px 7px 14px 14px;',
    '  background: #1a7f37; color: #fff; font-size: 13px; letter-spacing: 2px; border-radius: 8px 0 0 8px;',
    '  cursor: pointer; user-select: none; transform: translateX(calc(100% - 10px)); transition: transform 0.15s; }',
    '.tab:hover { transform: none; }',
    '.ov { position: fixed; inset: 0; z-index: 2147483001; display: none; flex-direction: column; background: #f2f3f5; color: #1d2129; font-size: 13px; }',
    '.ov.on { display: flex; }',
    '.hd { display: flex; align-items: center; gap: 12px; padding: 12px 20px; background: #1d2129; color: #fff; flex-wrap: wrap; }',
    '.ttl { font-size: 18px; font-weight: 600; }',
    '.wh { font-size: 13px; opacity: 0.85; }',
    '.asof { margin-left: auto; font-size: 13px; opacity: 0.85; }',
    '.hd label { display: flex; align-items: center; gap: 6px; font-size: 13px; opacity: 0.95; }',
    '.hd select { font-size: 13px; padding: 5px 6px; border-radius: 6px; border: 1px solid rgba(255,255,255,0.5); background: #1d2129; color: #fff; }',
    '.hb { border: 1px solid rgba(255,255,255,0.5); background: transparent; color: #fff; font-size: 13px; padding: 6px 12px; border-radius: 6px; cursor: pointer; }',
    '.hb:hover { background: rgba(255,255,255,0.12); }',
    '.hb.pri { background: #1a7f37; border-color: #1a7f37; font-weight: 600; }',
    '.hb.pri:hover { background: #146c2e; }',
    '.hb:disabled { opacity: 0.4; cursor: default; pointer-events: none; }',
    '.bd { flex: 1; min-height: 0; overflow: auto; padding: 14px 20px 24px; display: flex; flex-direction: column; gap: 14px; }',
    '.st { font-size: 13px; line-height: 1.5; padding: 8px 14px; border-radius: 8px; white-space: pre-line; }',
    '.st.idle { background: #e5e6eb; color: #4e5969; }',
    '.st.loading { background: #e8f3ff; color: #165dff; }',
    '.st.ok { background: #e8ffea; color: #00761c; }',
    '.st.warn { background: #fff7e8; color: #b25e00; }',
    '.st.err { background: #ffece8; color: #c9190c; }',
    '.bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }',
    '.bar input[type=text] { font-size: 13px; padding: 6px 10px; border: 1px solid #c9cdd4; border-radius: 6px; width: 270px; outline: none; background: #fff; color: #1d2129; }',
    '.bar input[type=text]:focus { border-color: #1a7f37; }',
    '.bar label { display: flex; align-items: center; gap: 5px; cursor: pointer; user-select: none; }',
    '.bar .sp { margin-left: auto; }',
    // 每种状态一套颜色：--c 主色，--bg 卡片底色，--bd 卡片边线
    '.s-waitpick { --c: #0e8f9c; --bg: #eefafb; --bd: #a9dde3; }',
    '.s-picking { --c: #d9730d; --bg: #fff4e6; --bd: #f7d7ae; }',
    '.s-picked { --c: #1d6fe0; --bg: #edf4ff; --bd: #c5dbfa; }',
    '.s-reviewing { --c: #17914f; --bg: #e9f9ef; --bd: #b7e6c9; }',
    '.dot { width: 10px; height: 10px; border-radius: 50%; background: var(--c); flex: none; }',
    '.chip { display: inline-flex; align-items: center; gap: 7px; padding: 6px 14px; border: 1px solid #c9cdd4; border-radius: 999px; background: #fff;',
    '  font-size: 13px; cursor: pointer; user-select: none; }',
    '.chip .n { font-weight: 700; font-variant-numeric: tabular-nums; }',
    '.chip:hover { border-color: var(--c, #4e5969); }',
    '.chip.on { border-color: var(--c, #1d2129); background: var(--bg, #e5e6eb); box-shadow: inset 0 0 0 1px var(--c, #1d2129); }',
    '.chip.zero { opacity: 0.5; }',
    '.chip.dc { padding: 4px 12px; }',
    '.chip .u { font-size: 12px; opacity: 0.75; }',
    '.chip.late { --c: #c9190c; --bg: #fff1f0; border-color: #f3b0a9; color: #c9190c; }',
    '.chip.today { --c: #1d2129; border-color: #4e5969; }',
    '.bar .vsep { width: 1px; height: 18px; background: #d5d9df; }',
    // 各应出库日期的出库单数：已经过了的日期标红，今天的加深
    '.due { display: flex; flex-wrap: wrap; gap: 5px 6px; align-items: center; font-size: 12px; }',
    '.due .lab { color: #4e5969; margin-right: 2px; }',
    '.dd { padding: 2px 8px; border-radius: 6px; background: #fff; border: 1px solid #d5d9df; font-variant-numeric: tabular-nums; white-space: nowrap; }',
    '.dd b { font-size: 14px; }',
    '.dd.late { background: #fff1f0; border-color: #f3b0a9; color: #c9190c; }',
    '.dd.today { border-color: #4e5969; }',
    '.due .relook { margin-left: auto; }',
    '.sec { display: flex; flex-direction: column; gap: 10px; }',
    '.sh { display: flex; align-items: center; gap: 8px; font-size: 15px; font-weight: 600; padding-top: 4px; }',
    '.sh .cnt { font-variant-numeric: tabular-nums; }',
    '.sh .d { font-size: 12px; color: #86909c; font-weight: 400; margin-left: 6px; }',
    '.sh .fold { margin-left: auto; padding: 3px 12px; border: 1px solid #c9cdd4; border-radius: 999px; background: #fff; font-size: 12px; font-weight: 400;',
    '  color: #4e5969; cursor: pointer; user-select: none; white-space: nowrap; }',
    '.sh .fold:hover { border-color: var(--c); color: var(--c); }',
    // 收起的那一行加一条底线，看得出下面是收着的
    '.sec.folded .sh { padding-bottom: 8px; border-bottom: 1px dashed #c9cdd4; }',
    '.sec.folded .sh .fold { border-color: var(--c); color: var(--c); }',
    '.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(430px, 1fr)); gap: 12px; align-items: start; }',
    '.pc { background: var(--bg); border: 1px solid var(--bd); border-left: 6px solid var(--c); border-radius: 8px; padding: 10px 12px 12px;',
    '  display: flex; flex-direction: column; gap: 7px; min-width: 0; }',
    // 还没开始拣的卡片用虚线边，一眼和已经在作业的分开
    '.pc.notyet { border-style: dashed; border-left-style: solid; }',
    // 异常卡片：醒目的红框，右上角标出是生产异常还是 UPH 异常（用户 2026-12-09 要的）
    '.pc.alert { border: 2px solid #e0241b; border-left: 6px solid var(--c); box-shadow: 0 0 0 3px rgba(224, 36, 27, 0.22); }',
    '.ab { margin-left: auto; padding: 2px 8px; border-radius: 4px; font-size: 12px; font-weight: 700; color: #fff; white-space: nowrap; }',
    '.ab.t-prod { background: #e0241b; }',
    '.ab.t-uph { background: #b4470a; }',
    '.ab + .ab, .ab + .wms, .ab + .badge { margin-left: 0; }',
    '.uph { font-variant-numeric: tabular-nums; font-weight: 600; color: #4e5969; white-space: nowrap; }',
    '.uph.low { color: #e0241b; font-weight: 700; }',
    '.bar.cfg { gap: 6px; color: #4e5969; }',
    '.bar.cfg .cl { font-weight: 600; color: #1d2129; margin-right: 4px; }',
    '.bar.cfg input[type=number] { width: 62px; padding: 4px 6px; border: 1px solid #c9cdd4; border-radius: 6px; font-size: 13px; text-align: right; background: #fff; color: #1d2129; }',
    '.bar.cfg .lk { color: #1d6fe0; cursor: pointer; text-decoration: underline; margin-left: 6px; }',
    '.bar.cfg .n-prod { color: #e0241b; font-weight: 700; }',
    '.bar.cfg .n-uph { color: #b4470a; font-weight: 700; }',
    '.ph { display: flex; align-items: center; gap: 8px; }',
    '.no { font-size: 16px; font-weight: 700; font-variant-numeric: tabular-nums; }',
    '.no .pre { color: #86909c; font-weight: 400; font-size: 12px; }',
    '.badge { margin-left: auto; padding: 3px 11px; border-radius: 999px; background: var(--c); color: #fff; font-size: 13px; font-weight: 600; white-space: nowrap; }',
    // 待拣选的卡片：状态标签左边再标一个 WMS 里原本的状态，三种各一个颜色
    '.wms { margin-left: auto; padding: 2px 9px; border-radius: 999px; border: 1px solid currentColor; font-size: 12px; font-weight: 600; white-space: nowrap; background: #fff; }',
    '.wms + .badge { margin-left: 0; }',
    '.wms.w300 { color: #8d6e63; }',
    '.wms.w303 { color: #0e8f9c; }',
    '.wms.w350 { color: #a67c00; }',
    '.meta { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: center; font-size: 12px; color: #4e5969; }',
    '.meta .tot { font-size: 14px; color: #1d2129; }',
    '.meta .tot b { font-size: 18px; font-variant-numeric: tabular-nums; }',
    '.tag { padding: 1px 7px; border-radius: 4px; background: rgba(0,0,0,0.06); white-space: nowrap; }',
    '.tag.hit { outline: 2px solid #f53f3f; outline-offset: 1px; }',
    '.line { font-size: 13px; line-height: 1.5; }',
    '.line b { font-variant-numeric: tabular-nums; }',
    '.line .wt { color: var(--c); font-weight: 700; }',
    '.line .red { color: #e0241b; font-weight: 700; }',
    '.muted { color: #86909c; }',
    // 进度：大数字 + 进度条
    '.pg { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; font-size: 13px; }',
    '.pg .big { font-size: 22px; font-weight: 700; font-variant-numeric: tabular-nums; color: var(--c); line-height: 1.1; }',
    '.pg .of { font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; }',
    '.pg .rest { margin-left: auto; color: #4e5969; }',
    '.pb { height: 8px; border-radius: 4px; background: rgba(0,0,0,0.08); overflow: hidden; }',
    '.pb > i { display: block; height: 100%; background: var(--c); border-radius: 4px; }',
    // 能点的「待查」：点一下只查这一张
    '.ask { color: #165dff; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; white-space: nowrap; }',
    '.ask:hover { color: #0e42d2; }',
    '.relook { margin-left: 8px; color: #86909c; font-size: 11px; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; white-space: nowrap; }',
    '.relook:hover { color: #1d2129; }',
    // 复核员一行一个，四列对齐：复核员 / 复核单数 / 第一个 → 最后一个 / 时长
    '.rv { display: grid; grid-template-columns: minmax(0, 1fr) auto auto auto auto; gap: 4px 12px; padding-top: 7px; border-top: 1px dashed var(--bd); }',
    '.rv .lab { grid-column: 1 / -1; font-size: 12px; color: #86909c; }',
    '.rr { grid-column: 1 / -1; display: grid; grid-template-columns: subgrid; align-items: center; padding: 3px 8px; border-radius: 6px;',
    '  background: #fff; border: 1px solid #d5d9df; font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }',
    '.rr .rn { min-width: 0; overflow: hidden; text-overflow: ellipsis; font-weight: 600; }',
    '.rr .rq { text-align: right; color: #4e5969; }',
    '.rr .rq b { color: #1d2129; font-size: 14px; }',
    '.rr .rt { color: #4e5969; }',
    '.rr .rd { text-align: right; font-weight: 600; }',
    '.rr.hit { outline: 2px solid #f53f3f; outline-offset: 1px; }',
    '.foot { font-size: 12px; color: #86909c; line-height: 1.5; }',
    '.empty { color: #86909c; padding: 30px 8px; text-align: center; font-size: 14px; }',
    '.hint { color: #86909c; font-size: 12px; line-height: 1.6; }',
  ].join('\n');

  const host = document.createElement('div');
  host.id = 'ttp-single-board-host';
  const root = host.attachShadow({ mode: 'open' });
  const uiSheet = new CSSStyleSheet();
  uiSheet.replaceSync(UI_CSS);
  root.adoptedStyleSheets = [uiSheet];

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  const readStore = (key) => { try { return (gm.get ? gm.get(key, '') : localStorage.getItem(key)) || ''; } catch (e) { return ''; } };
  const writeStore = (key, raw) => { try { if (gm.set) gm.set(key, raw); else localStorage.setItem(key, raw); } catch (e) { /* 存不了就算了 */ } };

  // 记住的选项：自动刷新间隔、要不要查应出库日期、要不要查复核明细
  const PREFS_KEY = 'ttpSingleBoardPrefs';
  function loadPrefs() {
    let saved = {};
    try { saved = JSON.parse(readStore(PREFS_KEY) || '{}') || {}; } catch (e) { /* 存坏了就用默认 */ }
    return { auto: CONFIG.autoMinutes.indexOf(num(saved.auto)) >= 0 ? num(saved.auto) : 0, showDue: saved.showDue !== false, showRev: saved.showRev !== false,
      // 收起了哪几种状态的卡片（用户 2026-12-08 要的）：记住，刷新、下次打开都还是收着的
      collapsed: Array.isArray(saved.collapsed) ? saved.collapsed.filter((k) => !!STATUS_BY[k]) : [],
      alert: alertPrefs(saved.alert) };
  }
  // 页面上方改过的异常口径：只认大于 0 的数，没改过或填得不对的用默认值
  function alertPrefs(saved) {
    const out = {};
    ['pickUph', 'reviewUph', 'blockHours'].forEach((k) => { const v = Number(saved && saved[k]); out[k] = Number.isFinite(v) && v > 0 ? v : CONFIG.alert[k]; });
    return out;
  }
  function savePrefs() { writeStore(PREFS_KEY, JSON.stringify(state.prefs)); }

  // data：最近一次刷新拉回来的原始数据；board：按当前时间算好的卡片。下面几个都是「拣选单号 → …」：
  // due：各应出库日期的出库单数 { days, total, cancelled, noDate, rows, at }；pkg：包裹清单 { pkgs, cancelled, noPkg, rows, at }
  // ——这两样是同一次反查出库单得来的，看板上的拣选单都可能有；
  // rev：包裹号 → 已完成的复核任务（完成了就不会再变，不重查）；live：包裹号 → 还没完成的复核任务；
  // revAt：复核任务最近一次查全的时间——这三样只记复核中的拣选单
  const state = {
    run: null, data: null, board: null,
    due: new Map(), pkg: new Map(), rev: new Map(), live: new Map(), revAt: new Map(),
    // 反查出库单时报过错的拣选单：拣选单号 → { at, text }
    pkgErr: new Map(), lastError: null,
    // 接口连着报错后暂停查询：{ until, text }；WMS 要求滑块验证时是 { until, text, verify: true }，
    // until 跟着公用账本走（见 verifyUntil）：到点自动再试，人重新勾选可以马上解除
    pkgPause: null,
    // due：选中的应出库日期（'2026-12-05' 这样的日期，或 DUE_NONE = 未查到），空 = 全部
    filter: { status: new Set(), due: new Set(), q: '' },
    prefs: { auto: 0, showDue: true, showRev: true, collapsed: [] },
    autoTimer: null, nextAuto: 0,
    // 自动刷新从哪儿算起：autoOwn = 这个标签页自己上一次刷完的时间；
    // autoSeen = 看到别的标签页最近一次开始刷新的时间（刚打开页面时从打开那一刻算，所以新页面先等一个间隔）
    autoOwn: 0, autoSeen: Date.now(),
    // 拣选单 / 任务列表本身被要求滑块验证时，自动刷新先停下，等人手动点一次「刷新」
    autoHold: false,
  };
  state.prefs = loadPrefs();
  // 现在用的异常口径：默认值 + 页面上方改过的
  const alertCfg = () => Object.assign({}, CONFIG.alert, state.prefs.alert);
  // 最近一次整轮刷新的结果，给定时播报看的：{ at, kind: 'ok' | 'warn' | 'err' | 'stop', calls, text, verify, login }
  const watch = { last: null };

  // 反查出库单的结果记在油猴存储里：一张拣选单只反查一次，刷新页面、隔天再开也不重查。
  // 已经不在看板上的拣选单每次刷新都会清掉，所以这两份记录不会越存越多。
  // 各应出库日期的单数很小，看板上的都记；包裹清单大（一张拣选单一两百个包裹号），只记复核中的——
  // 所以刷新页面之后，一张之前查过的拣选单进了复核，会为包裹清单再反查一次
  const DUE_KEY = 'ttpSingleBoardDue';
  const PKG_KEY = 'ttpSingleBoardPkgs';
  function loadStores() {
    let saved = {};
    try { saved = JSON.parse(readStore(DUE_KEY) || '{}') || {}; } catch (e) { /* 读不到就当没记过 */ }
    Object.keys(saved).forEach((no) => {
      const d = saved[no] || {};
      if (!num(d.at) || !(num(d.rows) > 0) || !Array.isArray(d.days)) return;
      state.due.set(no, { days: d.days.filter((x) => x && x.day).map((x) => ({ day: String(x.day), n: num(x.n) })),
        total: num(d.total), cancelled: num(d.cancelled), noDate: num(d.noDate), rows: num(d.rows), at: num(d.at) });
    });
    saved = {};
    try { saved = JSON.parse(readStore(PKG_KEY) || '{}') || {}; } catch (e) { /* 同上 */ }
    Object.keys(saved).forEach((no) => {
      const d = saved[no] || {};
      if (!num(d.at) || !Array.isArray(d.pkgs)) return;
      state.pkg.set(no, { pkgs: d.pkgs.map(String), cancelled: num(d.cancelled), noPkg: num(d.noPkg), rows: num(d.rows), at: num(d.at) });
    });
  }
  function saveStores() {
    const due = {};
    state.due.forEach((d, no) => { if (d.rows > 0) due[no] = d; });
    writeStore(DUE_KEY, JSON.stringify(due));
    // 还没刷新过（不知道哪些在复核中）时原样留着，不动存储里的包裹清单
    if (!state.board) return;
    const reviewing = new Set(state.board.cards.filter((c) => c.status === 'reviewing').map((c) => c.pickNo));
    const pkg = {};
    state.pkg.forEach((d, no) => { if (reviewing.has(no)) pkg[no] = d; });
    writeStore(PKG_KEY, JSON.stringify(pkg));
  }
  loadStores();

  // WMS 要求滑块验证时写给人看的话。until：停查到什么时候（毫秒），到点自动再试
  function verifyText(detail, until) {
    return '应出库日期和复核明细没查：WMS 要求做滑块验证（' + detail + '）。所有看板先停查这一项' +
      (until ? '到 ' + fmtClock(Math.floor(until / 1000), warehouseTz()).slice(0, 5) : '') + '，到点自动再试。想马上查：在 WMS 里打开「交易发货单」页面，' +
      '手动拖完弹出的滑块、等页面正常出数据，再回看板把上面「查应出库日期」或「查复核明细」的勾去掉再勾上，然后点刷新';
  }

  const tab = el('div', 'tab', '一单一看板');
  tab.title = '单品单件拣选单：拣到第几单、复核到第几单、每个复核员复核了多少';
  const ov = el('div', 'ov');
  const hd = el('div', 'hd');
  const ttl = el('div', 'ttl', '一单一看板');
  const whEl = el('div', 'wh');
  const asofEl = el('div', 'asof');
  const autoLab = el('label', '', '自动刷新');
  const autoSel = el('select');
  CONFIG.autoMinutes.forEach((m) => {
    const o = el('option', '', m ? m + ' 分钟' : '关');
    o.value = String(m);
    autoSel.append(o);
  });
  autoSel.value = String(state.prefs.auto);
  autoLab.append(autoSel);
  const runBtn = el('button', 'hb pri', '刷新');
  const stopBtn = el('button', 'hb', '停止');
  const closeBtn = el('button', 'hb', '返回 WMS  ✕');
  hd.append(ttl, whEl, asofEl, autoLab, runBtn, stopBtn, closeBtn);

  const bd = el('div', 'bd');
  const st = el('div', 'st idle', '还没有查询');
  const bar = el('div', 'bar');
  const chips = el('div', 'bar');
  const qInput = el('input');
  qInput.type = 'text';
  qInput.placeholder = '搜 拣选单号 / 容器号 / 拣选员 / 复核员';
  const revLab = el('label');
  const revBox = el('input');
  revBox.type = 'checkbox';
  revBox.checked = state.prefs.showRev;
  revLab.append(revBox, document.createTextNode('查复核明细'));
  revLab.title = '勾上后，复核中的拣选单会多查两步：① 按拣选单反查名下的出库单拿包裹号（交易发货单接口，一张拣选单 1 个请求，查到后记住不再查；' +
    '查应出库日期时已经查过的不用再查）；② 按包裹查复核任务（100 个包裹 1 个请求，已经复核完的包裹记住不再查）。不勾就只看拣选进度和开始复核的时间';
  const dueLab = el('label');
  const dueBox = el('input');
  dueBox.type = 'checkbox';
  dueBox.checked = state.prefs.showDue;
  dueLab.append(dueBox, document.createTextNode('查应出库日期'));
  dueLab.title = '勾上后会反查每张拣选单名下的出库单（已取消的不数），按应出库日期数单数：一张拣选单 1 个请求（超过 500 单的 2 个），查到后记住不再查；' +
    '想更新某一张，点卡片上「应出库」那一行末尾的「重查」。这个接口请求多了 WMS 会要求滑块验证，不需要看应出库日期时可以不勾';
  const shown = el('span', 'hint sp');
  bar.append(chips, qInput, shown);
  // 第二行：两个「查不查」的勾，后面是按应出库日期筛选的标签
  const bar2 = el('div', 'bar');
  const dueChips = el('div', 'bar');
  bar2.append(dueLab, revLab, el('span', 'vsep'), dueChips);
  // 第三行：异常口径。改了马上重算卡片上的标记（不用重新查），并记在这台电脑上；定时播报读的也是这里的数
  const bar3 = el('div', 'bar cfg');
  const alertBoxes = {};
  const numBox = (key, step, title) => {
    const i = el('input');
    i.type = 'number';
    i.min = '0';
    i.step = step;
    i.value = String(state.prefs.alert[key]);
    i.title = title;
    i.addEventListener('change', () => {
      const v = Number(i.value);
      state.prefs.alert[key] = Number.isFinite(v) && v > 0 ? v : CONFIG.alert[key];
      i.value = String(state.prefs.alert[key]);
      savePrefs();
      if (state.board) render();
    });
    alertBoxes[key] = i;
    return i;
  };
  const alertReset = el('span', 'lk', '恢复默认');
  alertReset.title = '改回默认值：拣货 ' + CONFIG.alert.pickUph + '、复核 ' + CONFIG.alert.reviewUph + '、' + CONFIG.alert.blockHours + ' 小时';
  alertReset.addEventListener('click', () => {
    state.prefs.alert = alertPrefs(null);
    Object.keys(alertBoxes).forEach((k) => { alertBoxes[k].value = String(state.prefs.alert[k]); });
    savePrefs();
    if (state.board) render();
  });
  const alertSum = el('span', 'sp');
  const cfgText = (t) => document.createTextNode(t);
  bar3.append(el('span', 'cl', '异常口径'), cfgText('UPH 异常：拣货每小时低于'),
    numBox('pickUph', '1', '拣货 UPH = 已拣件数 ÷ 拣选用时（从开始拣选算起）。拣了满 ' + CONFIG.alert.minMinutes + ' 分钟才算，低于这个数就标红、算 UPH 异常'),
    cfgText('件 · 复核每小时低于'),
    numBox('reviewUph', '1', '复核 UPH = 某个复核员在这张拣选单上复核的件数 ÷ 他第一个到最后一个包裹的时长。满 ' + CONFIG.alert.minMinutes + ' 分钟才算，低于这个数就标红、算 UPH 异常'),
    cfgText('件'), el('span', 'vsep'), cfgText('生产异常：停在一个状态超过'),
    numBox('blockHours', '0.5', '卡片停在现在这个状态（卡片上「已 X」那个时间）超过这么多小时，算生产异常'),
    cfgText('小时'), alertReset, alertSum);
  const content = el('div', '');
  content.style.cssText = 'display:flex;flex-direction:column;gap:18px;';
  bd.append(st, bar, bar2, bar3, content);
  ov.append(hd, bd);
  root.append(tab, ov);

  function setStatus(kind, text) {
    st.className = 'st ' + kind;
    st.textContent = text;
  }

  function rebuild() {
    const d = state.data;
    if (!d) { state.board = null; return; }
    state.board = buildBoard(d.picks, d.tasks, Math.floor(Date.now() / 1000), d.tz,
      { due: state.due, pkg: state.pkg, rev: state.rev, live: state.live, revAt: state.revAt });
  }

  // 反查出库单这一步现在是不是停着（滑块验证 / 连着报错），或者这一张报过错
  function lookupTrouble(pickNo) {
    const p = state.pkgPause && Date.now() < state.pkgPause.until ? state.pkgPause : null;
    return (p && p.verify ? p : null) || state.pkgErr.get(pickNo) || p;
  }

  function relookEl(at, tz, pickNo) {
    const again = el('span', 'relook', '重查');
    again.title = '这张拣选单的出库单是 ' + fmtTime(Math.floor(at / 1000), tz) + ' 查的，查到后不再自动重查。点一下只把这一张的出库单重新查一遍' +
      '（应出库日期、包裹清单、复核任务都跟着更新；之后新取消的出库单会从数里扣掉），不整个刷新';
    again.addEventListener('click', (ev) => { ev.stopPropagation(); lookupOne(pickNo, true); });
    return again;
  }

  // 「待查 / 没查到」这几个字做成能点的：点一下只查这一张拣选单，不用等整个刷新（用户 2026-12-08 要的）。
  // e：这一张现在为什么没查到（滑块验证 / 报错），没有就是单纯还没轮到
  function askEl(text, e, pickNo) {
    const x = el('span', 'ask', text);
    x.title = (e ? (e.verify ? verifyText(e.text, e.until) : 'WMS 返回错误：' + e.text) + '\n\n' : '') +
      '点一下只查这一张拣选单（反查出库单 1 个请求，超过 500 单的 2 个；复核中的再查它的复核任务），不整个刷新。' +
      (e && e.verify ? '请先在 WMS 里做完滑块验证再点。' : '') + '正在刷新的时候点了不起作用，等这一轮查完再点';
    x.addEventListener('click', (ev) => { ev.stopPropagation(); lookupOne(pickNo, false); });
    return x;
  }

  // 卡片上「应出库」那一行：一个日期一个小格，写这一天应出库的有多少单。过了应出库日期的标红，今天的加深
  function dueEl(c, tz, today) {
    const row = el('div', 'due');
    row.append(el('span', 'lab', '应出库'));
    const d = c.due;
    if (!d) {
      const e = state.prefs.showDue ? lookupTrouble(c.pickNo) : null;
      row.append(askEl(e ? (e.verify ? '没查（WMS 要求滑块验证）' : '没查到（WMS 报错）') : (state.prefs.showDue ? '待查' : '没查'), e, c.pickNo));
      return row;
    }
    d.days.forEach((x) => {
      const late = x.day < today;
      const cell = el('span', 'dd' + (late ? ' late' : (x.day === today ? ' today' : '')));
      cell.append(document.createTextNode(x.day.slice(5) + ' '), el('b', '', String(x.n)), document.createTextNode(' 单'));
      cell.title = x.day + ' 应出库 ' + x.n + ' 单' + (late ? '（已经过了应出库日期）' : (x.day === today ? '（今天）' : ''));
      row.append(cell);
    });
    if (d.noDate) row.append(el('span', 'dd', '没有应出库时间 ' + d.noDate + ' 单'));
    if (!d.total && !d.cancelled) row.append(el('span', 'muted', c.orders ? '没查到出库单（拣选单上写着 ' + c.orders + ' 单）' : '没有出库单'));
    if (d.cancelled) row.append(el('span', 'muted', '另有已取消 ' + d.cancelled + ' 单不计'));
    row.append(relookEl(d.at, tz, c.pickNo));
    return row;
  }

  // 「已拣 / 已复核 X / N 单」那一行加一条进度条
  function progressEl(label, n, total, rest, extra) {
    const wrap = document.createDocumentFragment();
    const pg = el('div', 'pg');
    pg.append(el('span', '', label), el('span', 'big', String(n)), el('span', 'of', '/ ' + total + ' 单'));
    if (rest || extra) {
      const r = el('span', 'rest', rest || '');
      if (extra) r.append(extra);
      pg.append(r);
    }
    const pb = el('div', 'pb');
    const fill = el('i');
    fill.style.width = (total > 0 ? Math.max(0, Math.min(100, (n / total) * 100)) : 0).toFixed(1) + '%';
    pb.append(fill);
    wrap.append(pg, pb);
    return wrap;
  }

  // 「UPH 86」这样的小标签，低于设定值的标红。x：{ uph, low }；what：算的是什么，写在悬停提示里
  function uphEl(x, limit, what) {
    const e = el('span', 'uph' + (x.low ? ' low' : ''), 'UPH ' + Math.round(x.uph));
    e.title = what + '，每小时 ' + Math.round(x.uph) + ' 件' + (x.low ? '，低于设定的 ' + limit : '（设定的下限是 ' + limit + '）');
    return e;
  }

  // 复核中的卡片下半部分。fl：这张卡片上的异常（cardFlags 的结果）
  function reviewEl(c, tz, q, today, fl) {
    const frag = document.createDocumentFragment();
    const r = c.review;
    if (!r) {
      const e = state.prefs.showRev ? lookupTrouble(c.pickNo) : null;
      const line = el('div', 'line');
      // 勾了「查复核明细」的，这几个字能点：只查这一张；没勾的不查复核任务，点了也没用，就只是说明
      if (state.prefs.showRev) line.append(el('span', 'muted', '复核明细 '), askEl(e ? (e.verify ? '没查（WMS 要求滑块验证）' : '没查到（WMS 报错）') : '待查', e, c.pickNo));
      else line.append(el('span', 'muted', '复核明细没查（上面勾「查复核明细」）'));
      frag.append(line);
      return frag;
    }
    const restParts = [];
    if (r.queried) restParts.push(r.left ? '还剩 ' + r.left + ' 单' : '都复核完了');
    else restParts.push('复核任务待查');
    // 出库单只查一次，之后新取消的不会自己扣掉。「重查」平时在「应出库」那一行末尾；那一行没有数据时放在这里
    frag.append(progressEl('已复核', r.reviewed, r.total, restParts.join(' · '), c.due ? null : relookEl(r.at, tz, c.pickNo)));

    const span = el('div', 'line');
    if (r.first && r.last) {
      span.append(document.createTextNode('第一个包裹 ' + fmtShort(r.first, tz, today) + ' → 最后一个 ' + fmtShort(r.last, tz, today) + ' · 用了 '));
      span.append(el('b', '', durText(r.span)));
      span.append(el('span', 'muted', ' · 最后一个在 ' + durText(r.sinceLast) + '前'));
      span.title = '第一个包裹开始复核 → 最后一个已复核的包裹完成，整张拣选单算一个时长';
    } else {
      span.append(el('span', 'muted', r.queried ? '还没有复核完的包裹' : ''));
    }
    frag.append(span);

    const notes = [];
    // 已取消的单数「应出库」那一行已经写了，那一行没有数据时才在这里写
    if (r.cancelled && !c.due) notes.push('另有已取消 ' + r.cancelled + ' 单不计');
    if (r.abnormal) notes.push('其中异常完成 ' + r.abnormal + ' 单');
    if (r.doing) notes.push('正在复核 ' + r.doing + ' 单');
    if (r.noTask) notes.push('有 ' + r.noTask + ' 个包裹没查到复核任务');
    if (r.noPkg) notes.push('有 ' + r.noPkg + ' 张出库单没有包裹号');
    if (!r.total) notes.push(c.orders ? '没查到出库单（拣选单上写着 ' + c.orders + ' 单）' : '没有出库单');
    else if (r.total + r.cancelled + r.noPkg !== c.orders) notes.push('拣选单上写着 ' + c.orders + ' 单，查到 ' + (r.total + r.cancelled + r.noPkg) + ' 张出库单');
    if (notes.length) frag.append(el('div', 'foot', notes.join(' · ')));

    if (r.people.length) {
      const rv = el('div', 'rv');
      rv.append(el('span', 'lab', '复核员 ' + r.people.length + ' 人 · 复核单数 · 第一个 → 最后一个包裹 · 时长 · UPH（按件，满 ' + CONFIG.alert.minMinutes + ' 分钟才算）'));
      r.people.forEach((x) => {
        const row = el('div', 'rr');
        const qty = el('span', 'rq');
        qty.append(el('b', '', String(x.n)), document.createTextNode(' 单'));
        row.append(el('span', 'rn', x.name), qty,
          el('span', 'rt', x.first && x.last ? fmtShort(x.first, tz, today) + ' → ' + fmtShort(x.last, tz, today) : ''),
          el('span', 'rd', x.first && x.last ? durText(x.span) : ''),
          fl && fl.people.get(x.name) ? uphEl(fl.people.get(x.name), alertCfg().reviewUph, x.name + ' ' + durText(x.span) + ' 复核 ' + (x.q == null ? x.n : x.q) + ' 件') : el('span', 'uph', ''));
        row.title = x.name + ' 复核了 ' + x.n + ' 单' + (r.reviewed ? '（占已复核的 ' + Math.round((x.n / r.reviewed) * 100) + '%）' : '') +
          (x.first && x.last ? '\n第一个包裹 ' + fmtTime(x.first, tz) + ' 开始 → 最后一个 ' + fmtTime(x.last, tz) + ' 完成，用了 ' + durText(x.span) : '');
        if (q && x.name.toLowerCase().indexOf(q) >= 0) row.classList.add('hit');
        rv.append(row);
      });
      frag.append(rv);
    }
    return frag;
  }

  function cardEl(c, tz, q, today) {
    const a = alertCfg();
    const fl = cardFlags(c, a);
    const card = el('div', 'pc s-' + c.status + (c.prePick ? ' notyet' : '') + (fl.prod || fl.uph ? ' alert' : ''));

    const ph = el('div', 'ph');
    const no = el('div', 'no');
    const cut = Math.max(0, c.pickNo.length - 5);
    no.append(el('span', 'pre', c.pickNo.slice(0, cut)), document.createTextNode(c.pickNo.slice(cut)));
    no.title = c.pickNo;
    const badge = el('span', 'badge', c.statusText);
    badge.title = 'WMS 里拣选单的状态：' + c.wmsText;
    ph.append(no);
    // 异常卡片右上角标出异常类型，两种可以同时有
    if (fl.prod) {
      const t = el('span', 'ab t-prod', '生产异常');
      t.title = '停在「' + c.statusText + '」已经 ' + durText(c.waited) + '，超过了设定的 ' + a.blockHours + ' 小时';
      ph.append(t);
    }
    if (fl.uph) {
      const t = el('span', 'ab t-uph', 'UPH 异常');
      t.title = '拣货或复核的每小时件数低于设定值（拣货 ' + a.pickUph + '、复核 ' + a.reviewUph + '），卡片上标红的就是';
      ph.append(t);
    }
    // 看板上合成一种「待拣选」的，卡片上单独标出 WMS 里原本是 已创建 / 待拣选 / 已分配 哪一种（用户 2026-12-07 要的）
    if (c.prePick) {
      const wms = el('span', 'wms w' + c.pickStatus, c.wmsText);
      wms.title = 'WMS 里拣选单的状态是「' + c.wmsText + '」';
      ph.append(wms);
    }
    ph.append(badge);
    card.append(ph);

    const meta = el('div', 'meta');
    const tot = el('span', 'tot');
    tot.append(document.createTextNode('共 '), el('b', '', String(c.orders)), document.createTextNode(' 单'));
    meta.append(tot);
    const hit = (v) => !!q && String(v).toLowerCase().indexOf(q) >= 0;
    c.containers.forEach((code) => meta.append(el('span', 'tag' + (hit(code) ? ' hit' : ''), '容器 ' + code)));
    if (c.pickers.length) meta.append(el('span', 'tag' + (c.pickers.some(hit) ? ' hit' : ''), '拣选员 ' + c.pickers.join('、')));
    card.append(meta);

    const line = el('div', 'line');
    if (c.since) {
      line.append(document.createTextNode(c.sinceText + ' ' + fmtTime(c.since, tz) + ' · 已 '));
      // 正在拣的用红色：拣了多久是盯的重点
      line.append(el('span', c.status === 'picking' || fl.prod ? 'red' : 'wt', durText(c.waited)));
    } else if (c.status === 'picking' && c.pickClaimed) {
      // 拣选任务有人领了、还没开始拣：写出从领取到现在已经多久没开始。拣选用时从开始拣选算起，这时候还没有
      line.append(document.createTextNode('已领取未开始 · ' + fmtTime(c.pickClaimed, tz) + ' 领取 · 已 '));
      line.append(el('span', 'red', durText(c.claimedSec)));
      line.title = '拣选任务有人领了，到现在还没开始拣：现在 − 领取时间。这段时间不算拣选用时（用时从开始拣选算起），也不算进 UPH';
    } else {
      line.append(el('span', 'muted', c.sinceText + '时间未知'));
    }
    card.append(line);
    // 应出库日期：勾了「查应出库日期」就一直有这一行；没勾但已经有数据（复核中的单为了包裹清单反查过）也显示
    if (state.prefs.showDue || c.due) card.append(dueEl(c, tz, today));

    if (c.status === 'picking' || c.prePick) {
      const rest = c.prePick ? '还没开始拣' : (c.orders > c.picked ? '还剩 ' + (c.orders - c.picked) + ' 单' : '');
      card.append(progressEl('已拣', c.picked, c.orders, rest + (fl.pick && rest ? ' · ' : ''),
        fl.pick ? uphEl(fl.pick, a.pickUph, '拣货 ' + durText(c.pickSec) + ' 拣了 ' + c.picked + ' 件') : null));
      if (c.pickIdle && !c.prePick) card.append(el('div', 'foot', '有 ' + c.pickIdle + ' 条拣选任务还没人领取'));
    } else {
      const done = el('div', 'line');
      done.append(el('b', '', '已拣选'));
      const bits = [];
      if (c.picked && c.picked !== c.orders) bits.push('实拣 ' + c.picked + ' 件');
      if (c.pickStart && c.pickEnd) bits.push('拣选 ' + fmtShort(c.pickStart, tz, today) + ' → ' + fmtShort(c.pickEnd, tz, today) + ' · 用时 ' + durText(c.pickSec));
      if (bits.length) done.append(el('span', 'muted', ' · ' + bits.join(' · ')));
      if (fl.pick) done.append(el('span', 'muted', ' · '), uphEl(fl.pick, a.pickUph, '拣货 ' + durText(c.pickSec) + ' 拣了 ' + c.picked + ' 件'));
      card.append(done);
    }

    if (c.status === 'reviewing') card.append(reviewEl(c, tz, q, today, fl));
    return card;
  }

  function renderChips() {
    const b = state.board;
    chips.textContent = '';
    if (!b) return;
    const all = el('span', 'chip' + (state.filter.status.size ? '' : ' on'), '全部 ');
    all.append(el('span', 'n', String(b.total)));
    all.title = '看板上 ' + b.total + ' 张拣选单，共 ' + b.orders + ' 单';
    all.addEventListener('click', () => { state.filter.status.clear(); render(); });
    chips.append(all);
    STATUS.forEach((s) => {
      const chip = el('span', 'chip s-' + s.key + (state.filter.status.has(s.key) ? ' on' : '') + (b.counts[s.key] ? '' : ' zero'));
      chip.append(el('span', 'dot'), document.createTextNode(s.text + ' '), el('span', 'n', String(b.counts[s.key])));
      chip.title = s.desc + '。' + b.counts[s.key] + ' 张拣选单，共 ' + b.orderSum[s.key] + ' 单（可以多选）';
      chip.addEventListener('click', () => {
        if (state.filter.status.has(s.key)) state.filter.status.delete(s.key);
        else state.filter.status.add(s.key);
        render();
      });
      chips.append(chip);
    });
  }

  // 第二行的应出库日期标签：全部 / 未查到 / 查到的每个日期。数字是出库单数（不是拣选单张数，已取消的不计），可以多选
  function renderDueChips() {
    const b = state.board;
    dueChips.textContent = '';
    if (!b) return;
    const f = state.filter.due;
    const days = new Map(); // 日期 → { picks: 几张拣选单, orders: 共多少张出库单 }
    let none = 0; // 卡片上没有任何应出库日期的拣选单张数
    let noneOrders = 0; // 这些拣选单的出库单数：还没查的按拣选单上写的单数算，查过的按「没有应出库时间」的单数算
    b.cards.forEach((c) => {
      const list = c.due && c.due.days ? c.due.days : [];
      if (!list.length) { none++; noneOrders += c.due ? num(c.due.noDate) : num(c.orders); return; }
      list.forEach((x) => { const v = days.get(x.day) || { picks: 0, orders: 0 }; v.picks++; v.orders += x.n; days.set(x.day, v); });
    });
    let allOrders = noneOrders;
    days.forEach((v) => { allOrders += v.orders; });
    const numEl = (n) => { const s = el('span', 'n', String(n)); const u = el('span', 'u', ' 单'); const w = el('span', ''); w.append(s, u); return w; };
    // 选中的日期刷新后已经没有拣选单了：去掉，免得卡在一个点不到的筛选上
    Array.from(f).forEach((k) => { if (k !== DUE_NONE && !days.has(k)) f.delete(k); });
    const toggle = (k) => { if (f.has(k)) f.delete(k); else f.add(k); render(); };
    const today = dayKey(b.nowSec, b.tz);
    dueChips.append(el('span', 'hint', '应出库日期'));
    const all = el('span', 'chip dc' + (f.size ? '' : ' on'), '全部 ');
    all.append(numEl(allOrders));
    all.title = '不按应出库日期筛选。看板上 ' + b.total + ' 张拣选单，共 ' + allOrders + ' 张出库单（= 后面各标签的数加起来；已取消的不计）';
    all.addEventListener('click', () => { f.clear(); render(); });
    dueChips.append(all);
    const miss = el('span', 'chip dc' + (f.has(DUE_NONE) ? ' on' : '') + (none ? '' : ' zero'), '未查到 ');
    miss.append(numEl(noneOrders));
    miss.title = '卡片上没有应出库日期的拣选单 ' + none + ' 张（还没查、没查到，或者出库单全取消了 / 没有应出库时间），共 ' + noneOrders +
      ' 张出库单：还没查的按拣选单上写的单数算。点一下只看这些拣选单，可以多选';
    miss.addEventListener('click', () => toggle(DUE_NONE));
    dueChips.append(miss);
    Array.from(days.keys()).sort().forEach((day) => {
      const v = days.get(day);
      const late = day < today;
      const chip = el('span', 'chip dc' + (late ? ' late' : (day === today ? ' today' : '')) + (f.has(day) ? ' on' : ''), day.slice(5) + ' ');
      chip.append(numEl(v.orders));
      chip.title = day + (late ? '（已经过了应出库日期）' : (day === today ? '（今天）' : '')) + ' 应出库：' + v.orders + ' 张出库单（已取消的不计），在 ' + v.picks +
        ' 张拣选单里。点一下只看包含这一天的拣选单，可以多选';
      chip.addEventListener('click', () => toggle(day));
      dueChips.append(chip);
    });
  }

  function render() {
    const b = state.board;
    renderChips();
    renderDueChips();
    content.textContent = '';
    const d = state.data;
    whEl.textContent = (d && d.warehouse) || stored('WAREHOUSE_NAME');
    if (!b || !d) { asofEl.textContent = ''; shown.textContent = ''; return; }
    let asof = '数据时间 ' + fmtClock(d.asOf, d.tz);
    if (state.nextAuto) asof += ' · 下次自动刷新 ' + fmtClock(Math.floor(state.nextAuto / 1000), d.tz);
    asofEl.textContent = asof;
    const q = state.filter.q.trim().toLowerCase();
    const today = dayKey(b.nowSec, d.tz);
    const list = b.cards.filter((c) => cardVisible(c, state.filter));
    // 现在有几张异常卡片，写在异常口径那一行的末尾
    const flags = b.cards.map((c) => cardFlags(c, alertCfg()));
    alertSum.textContent = '';
    alertSum.append(cfgText('现在 '), el('span', 'n-prod', '生产异常 ' + flags.filter((f) => f.prod).length + ' 张'), cfgText(' · '),
      el('span', 'n-uph', 'UPH 异常 ' + flags.filter((f) => f.uph).length + ' 张'));
    shown.textContent = (list.length === b.total ? '共 ' + b.total + ' 张拣选单 · ' + b.orders + ' 单' : '显示 ' + list.length + ' / ' + b.total + ' 张') +
      (b.old.length ? '，另 ' + b.old.length + ' 张老单未显示' : '');
    shown.title = b.old.length ? '建了超过 ' + CONFIG.pick.maxAgeDays + ' 天、还停在这些状态的拣选单不显示：\n' +
      b.old.map((o) => o.pickNo + '（' + o.statusText + '，' + fmtTime(o.created, d.tz) + ' 建，' + o.orders + ' 单）').join('\n') : '';
    if (!list.length) {
      content.append(el('div', 'empty', b.total ? '没有符合筛选条件的拣选单' : '现在没有在作业的单品单件拣选单（待拣选 ~ 复核中）'));
      return;
    }
    STATUS.forEach((s) => {
      const cards = list.filter((c) => c.status === s.key);
      if (!cards.length) return;
      const sec = el('div', 'sec s-' + s.key);
      const sh = el('div', 'sh');
      // 每种状态那一行右边有个「收起」：点一下这种状态的卡片收起来只留这一行，再点展开
      const folded = state.prefs.collapsed.indexOf(s.key) >= 0;
      const fold = el('span', 'fold', folded ? '展开 ▾' : '收起 ▴');
      fold.title = folded ? '点一下把「' + s.text + '」的 ' + cards.length + ' 张卡片展开' : '点一下把「' + s.text + '」的卡片收起，只留这一行（会记住，刷新后还是收着的）';
      fold.addEventListener('click', () => {
        const at = state.prefs.collapsed.indexOf(s.key);
        if (at >= 0) state.prefs.collapsed.splice(at, 1);
        else state.prefs.collapsed.push(s.key);
        savePrefs();
        render();
      });
      sh.append(el('span', 'dot'), document.createTextNode(s.text + ' '),
        el('span', 'cnt', cards.length + ' 张 · ' + cards.reduce((n, c) => n + c.orders, 0) + ' 单'), el('span', 'd', s.desc), fold);
      sec.append(sh);
      if (!folded) {
        const grid = el('div', 'grid');
        cards.forEach((c) => grid.append(cardEl(c, d.tz, q, today)));
        sec.append(grid);
      } else {
        sec.classList.add('folded');
      }
      content.append(sec);
    });
  }

  function errorText(err) {
    const code = err && err.code;
    if (code === 'NO_WAREHOUSE') return '没有读到当前仓库，请先在 WMS 里选好仓库再点「刷新」。';
    if (code === 'HTTP' || code === 'PARSE') return '请求失败（' + code + ' ' + (err.detail || '') + '），登录可能已失效，请重新登录 WMS 后刷新页面。';
    if (code === 'API' && err.verify) {
      return 'WMS 要求做滑块验证（' + err.detail + '），脚本不会自动重试，自动刷新也先停了。' +
        '请在 WMS 里手动打开用到这一步的页面（比如「拣选单」列表或「任务管理」），拖完弹出的滑块、等页面正常出数据，再回来点「刷新」。';
    }
    if (code === 'API') return 'WMS 返回错误：' + err.detail;
    if (code === 'NETWORK' || code === 'TIMEOUT') return '网络不通或请求超时，请稍后再试。';
    if (code === 'TOO_MANY') return '请求数超过上限 ' + err.detail + ' 次，已停止。可以调大脚本顶部的 maxCalls。';
    if (code === 'CANCELLED') return '已停止。';
    return '出错了：' + (err && err.message ? err.message : String(err));
  }

  function setRunning(on) {
    runBtn.disabled = on;
    stopBtn.disabled = !on;
  }

  // ---------- 自动刷新 ----------
  // 设了自动刷新就一直按间隔刷，看板收起着也刷（用户 2026-12-10 要的；以前一收起就停）。规矩：
  //   · 同一个浏览器里开着好几个 WMS 标签页时，收起着的看板一个间隔里只让一个标签页去刷，别的轮空——不让每个标签页各刷各的、白占 WMS 的请求。
  //     靠 AUTO_KEY 记着的「最近一次有标签页开始刷新的时间」来认。看板展开着的标签页照自己的间隔刷，不轮空。
  //   · 打开看板的那一刻，这个标签页自己的数已经过了该刷的时间（它轮空了、电脑睡了一觉、定时器被浏览器压慢了），马上补刷一次。
  //   · 刚打开的页面先等一个间隔，再开始在收起状态下刷（第一次打开看板还是直接查）。
  //   · WMS 要求滑块验证时不自动刷新，等人手动点「刷新」。
  //   · 在别的标签页把自动刷新关了、改了间隔，这里到点时跟着变。
  const AUTO_KEY = 'ttpSingleBoardAutoAt';
  const AUTO_JITTER = Math.floor(Math.random() * 10000); // 收起着的标签页各自错开几秒，免得同时醒来、都以为这个间隔还没人刷过
  function autoStamp() {
    let v = 0;
    try { v = Number(gm.get ? gm.get(AUTO_KEY, 0) : localStorage.getItem(AUTO_KEY)) || 0; } catch (e) { /* 读不到就当没人刷过 */ }
    return v > 0 && v <= Date.now() + 1000 ? v : 0;
  }
  function markAuto() {
    try { if (gm.set) gm.set(AUTO_KEY, Date.now()); else localStorage.setItem(AUTO_KEY, String(Date.now())); } catch (e) { /* 记不了就算了，顶多几个标签页各刷各的 */ }
  }
  // 别的标签页改过自动刷新的间隔（或关了）：这里跟上
  function syncAutoPref() {
    const saved = loadPrefs().auto;
    if (saved !== state.prefs.auto) { state.prefs.auto = saved; autoSel.value = String(saved); }
  }
  // 这个标签页下一次该刷的时间。展开着：自己上一次刷完 + 间隔；收起着：自己和别的标签页里最近的那一次 + 间隔，再错开几秒
  function autoDue() {
    const ms = state.prefs.auto * 60000;
    return ov.classList.contains('on') ? state.autoOwn + ms : Math.max(state.autoOwn, state.autoSeen) + ms + AUTO_JITTER;
  }
  function scheduleAuto() {
    if (state.autoTimer) { clearTimeout(state.autoTimer); state.autoTimer = null; }
    state.nextAuto = 0;
    syncAutoPref();
    // WMS 要求滑块验证时不自动刷新，等人手动点「刷新」
    if (!state.prefs.auto || state.autoHold) return;
    const due = autoDue();
    state.nextAuto = Math.max(due, Date.now());
    // 到点的计时用页面自己的定时器就行：页面在后台时它最多晚一分钟
    state.autoTimer = setTimeout(autoTick, Math.max(0, due - Date.now()));
  }
  function autoTick() {
    state.autoTimer = null;
    state.nextAuto = 0;
    if (state.run) return; // 正在查：查完会重新排
    syncAutoPref();
    if (!state.prefs.auto || state.autoHold) return;
    if (!ov.classList.contains('on')) {
      // 收起着：这个间隔里已经有标签页刷过了，这里轮空，从它那一次算起再等一个间隔
      const last = autoStamp();
      if (last > state.autoSeen) state.autoSeen = last;
      if (last && Date.now() - last < state.prefs.auto * 60000) { scheduleAuto(); return; }
    }
    start();
  }

  // 把一批包裹的复核任务记进 state：完成的进 rev（以后不再查），没完成的进 live（下次接着查）
  function applyRecheck(chunk, tasks, owner) {
    chunk.forEach((pkg) => { const m = state.live.get(owner.get(pkg)); if (m) m.delete(pkg); });
    bestByPkg(tasks).forEach((t, pkg) => {
      const pickNo = owner.get(pkg);
      if (!pickNo) return;
      const map = doneSt(t.st) ? state.rev : state.live;
      if (!map.has(pickNo)) map.set(pickNo, new Map());
      map.get(pickNo).set(pkg, t);
    });
  }

  // 一次刷新：先出卡片，再给复核中的拣选单补包裹清单和复核任务（查到一张更新一张）
  async function start() {
    if (state.run) return;
    const run = { cancelled: false, calls: 0, step: '' };
    state.run = run;
    setRunning(true);
    markAuto(); // 告诉别的标签页：这个间隔已经有人在刷了
    if (state.autoTimer) { clearTimeout(state.autoTimer); state.autoTimer = null; state.nextAuto = 0; }
    const progress = (text) => { run.step = text; setStatus('loading', '查询中：' + text + '（已发 ' + run.calls + ' 个请求）'); };
    setStatus('loading', '开始查询…');
    let loaded = false;
    try {
      const call = caller(run);
      const data = await runBoard(run, call, progress);
      state.data = data;
      rebuild();
      // 已经不在看板上的拣选单，反查出库单的结果不用再记着；复核任务只给还在复核中的记
      const reviewing = () => state.board.cards.filter((c) => c.status === 'reviewing');
      const onBoard = new Set(state.board.cards.map((c) => c.pickNo));
      const inReview = new Set(reviewing().map((c) => c.pickNo));
      [state.due, state.pkg, state.pkgErr].forEach((m) => Array.from(m.keys()).forEach((no) => { if (!onBoard.has(no)) m.delete(no); }));
      [state.rev, state.live, state.revAt].forEach((m) => Array.from(m.keys()).forEach((no) => { if (!inReview.has(no)) m.delete(no); }));
      rebuild();
      render();
      loaded = true;

      const errTtl = CONFIG.errorRetryMinutes * 60000;
      const erredLately = (no) => { const e = state.pkgErr.get(no); return !!e && Date.now() - e.at < errTtl; };
      const paused = () => { const p = state.pkgPause; if (p && Date.now() >= p.until) state.pkgPause = null; return state.pkgPause; };
      // gateLeft / gateWhy / gateUntil：公用账本不让接着查时，还剩几张拣选单没查、是哪种原因（hold / budget）、到几点
      const stats = { pkgCalls: 0, pkgDone: 0, pkgLeft: 0, pkgPartial: 0, revCalls: 0, revLeft: 0, revMissing: 0, revFail: '', gateLeft: 0, gateWhy: '', gateUntil: 0 };
      const pkgFail = { picks: [], text: '', streak: 0, skipped: 0, verify: false };

      // ① 反查出库单：查一次同时拿到各应出库日期的单数和包裹清单，一张拣选单一个请求。
      //    勾了「查应出库日期」：看板上还没查过的拣选单都查；只勾了「查复核明细」：只查复核中、还没有包裹清单的。
      //    复核中的先查，其余按看板上的顺序（流程靠前、等得久的在前）。
      //    每查一张之前先看公用账本（gate）：被拦过还在停、或者这一阵查得够多了，就到此为止，剩下的留到以后的刷新
      if ((state.prefs.showDue || state.prefs.showRev) && !paused()) {
        const emptyTtl = CONFIG.pkg.emptyRecheckMinutes * 60000;
        const needDue = (c) => { const d = state.due.get(c.pickNo); return !d || (d.rows === 0 && Date.now() - d.at >= emptyTtl); };
        const needPkg = (c) => c.status === 'reviewing' && !state.pkg.has(c.pickNo);
        const want = state.board.cards
          .filter((c) => ((state.prefs.showDue && needDue(c)) || (state.prefs.showRev && needPkg(c))) && !erredLately(c.pickNo))
          .sort((a, b) => (a.status === 'reviewing' ? 0 : 1) - (b.status === 'reviewing' ? 0 : 1));
        const codes = cancelStatusCodes();
        for (let i = 0; i < want.length; i++) {
          const c = want[i];
          const room = gate.room();
          if (!room.ok) { stats.gateLeft = want.length - i; stats.gateWhy = room.why; stats.gateUntil = room.until; break; }
          const need = Math.max(1, Math.ceil(c.orders / CONFIG.pkg.pageSize));
          if (stats.pkgCalls + need > CONFIG.pkg.maxCalls) { stats.pkgLeft = want.length - i; break; }
          progress('出库单 ' + (i + 1) + ' / ' + want.length + ' 张拣选单');
          let res;
          try {
            res = await collectOrders(pkgFetch(call, false), c.pickNo);
          } catch (err) {
            // WMS 对这一张报错（接口有返回、只是返回的是错误）时记下来接着查别的；登录失效、断网这类照旧整个停下
            if (!err || err.code !== 'API') throw err;
            state.lastError = { at: Date.now(), step: run.step, path: err.path, code: err.apiCode, text: err.detail, raw: err.raw, picks: [c.pickNo] };
            state.pkgErr.set(c.pickNo, { at: Date.now(), text: err.detail });
            stats.pkgCalls++;
            pkgFail.picks.push(c.pickNo);
            pkgFail.text = err.detail;
            const rest = want.length - i - 1;
            // 要求滑块验证：这个标签页先停查这一项（账本上也记了，别的看板、别的标签页跟着一起停），到点自动再试；人把勾去掉再勾上可以马上解除
            if (err.verify) { pkgFail.verify = true; pkgFail.skipped = rest; state.pkgPause = { until: verifyUntil(), text: err.detail, verify: true }; rebuild(); render(); break; }
            rebuild();
            render();
            if (++pkgFail.streak >= CONFIG.failStreak) { pkgFail.skipped = rest; state.pkgPause = { until: Date.now() + CONFIG.pauseMinutes * 60000, text: err.detail }; break; }
            continue;
          }
          pkgFail.streak = 0;
          state.pkgErr.delete(c.pickNo);
          stats.pkgCalls += res.calls;
          if (!res.complete) stats.pkgPartial++;
          const at = Date.now();
          state.due.set(c.pickNo, Object.assign(dueSummary(res.list, data.tz, codes), { at }));
          state.pkg.set(c.pickNo, Object.assign(pkgList(res.list, codes), { at }));
          stats.pkgDone++;
          saveStores();
          rebuild();
          render();
        }
      }

      if (state.prefs.showRev) {
        // ② 复核任务：有包裹清单的拣选单里还没复核完的包裹，不分拣选单凑成 100 个一批
        const owner = new Map();
        const needPkgs = [];
        reviewing().forEach((c) => {
          const info = state.pkg.get(c.pickNo);
          if (!info) return;
          const done = state.rev.get(c.pickNo);
          info.pkgs.forEach((pkg) => { if (!(done && done.has(pkg)) && !owner.has(pkg)) { owner.set(pkg, c.pickNo); needPkgs.push(pkg); } });
        });
        const size = Math.max(1, CONFIG.task.pkgBatch);
        const processed = new Set();
        const win = taskWindow(data.tz, data.asOf);
        try {
          for (let i = 0; i < needPkgs.length; i += size) {
            if (stats.revCalls >= CONFIG.review.maxCalls) { stats.revLeft = needPkgs.length - i; break; }
            const chunk = needPkgs.slice(i, i + size);
            progress('复核任务 ' + (Math.floor(i / size) + 1) + ' / ' + Math.ceil(needPkgs.length / size) + ' 批（共 ' + needPkgs.length + ' 个包裹）');
            const before = run.calls;
            const res = await collectTasks((body) => call(CONFIG.task.apiPath, body), chunk, win, null, CONFIG.task.recheckTypes, '复核任务', size);
            stats.revCalls += run.calls - before;
            stats.revMissing += res.missing;
            applyRecheck(chunk, res.tasks, owner);
            chunk.forEach((pkg) => processed.add(pkg));
            rebuild();
            render();
          }
        } catch (err) {
          if (!err || err.code !== 'API' || err.verify) throw err;
          state.lastError = { at: Date.now(), step: run.step, path: err.path, code: err.apiCode, text: err.detail, raw: err.raw, picks: [] };
          stats.revFail = err.detail;
        }
        // 这张拣选单的包裹这一轮都查到了（或者之前就复核完了），才算查全
        reviewing().forEach((c) => {
          const info = state.pkg.get(c.pickNo);
          if (!info) return;
          const done = state.rev.get(c.pickNo);
          if (info.pkgs.every((pkg) => (done && done.has(pkg)) || processed.has(pkg))) state.revAt.set(c.pickNo, Date.now());
        });
        rebuild();
        render();
      }

      const b = state.board;
      const extra = [];
      if (stats.pkgCalls) extra.push(stats.pkgCalls + ' 个反查 ' + (stats.pkgDone + pkgFail.picks.length) + ' 张拣选单的出库单');
      if (stats.revCalls) extra.push(stats.revCalls + ' 个查复核任务');
      let msg = '刷新完成（' + fmtClock(data.asOf, data.tz) + '）：在作业的单品单件拣选单 ' + b.total + ' 张、共 ' + b.orders + ' 单（待拣选 ' + b.counts.waitpick + ' 张、拣选中 ' +
        b.counts.picking + ' 张、已拣选 ' + b.counts.picked + ' 张、复核中 ' + b.counts.reviewing + ' 张），发了 ' + run.calls + ' 个 WMS 请求' +
        (extra.length ? '（其中 ' + extra.join('、') + '）' : '') + '。';
      if (b.old.length) msg += '另有 ' + b.old.length + ' 张建了超过 ' + CONFIG.pick.maxAgeDays + ' 天的老单没有显示。';
      const notes = [];
      if (pkgFail.picks.length && !pkgFail.verify) {
        notes.push('有 ' + pkgFail.picks.length + ' 张拣选单的出库单没查到（应出库日期 / 复核明细出不来），WMS 返回错误：' + pkgFail.text + '（' + pkgFail.picks.slice(0, 3).join('、') + (pkgFail.picks.length > 3 ? ' 等' : '') + '）' +
          (pkgFail.streak >= CONFIG.failStreak ? '，连着 ' + CONFIG.failStreak + ' 张都报错' + (pkgFail.skipped > 0 ? '，剩下 ' + pkgFail.skipped + ' 张这次没再查' : '') :
            '，其余的照常查了；' + CONFIG.errorRetryMinutes + ' 分钟后再刷新会重查'));
      }
      const p = state.pkgPause;
      if (p && (state.prefs.showDue || state.prefs.showRev)) {
        if (p.verify) notes.push(verifyText(p.text, p.until) + (pkgFail.skipped > 0 ? '（这次还有 ' + pkgFail.skipped + ' 张没查）' : '') + '；卡片其余内容不受影响');
        else {
          notes.push('反查出库单的接口现在不通（WMS 返回错误：' + p.text + '），先停查到 ' + fmtClock(Math.floor(p.until / 1000), data.tz).slice(0, 5) +
            '，这期间刷新不再查它；想马上重试，把上面「查应出库日期」或「查复核明细」的勾去掉再勾上，然后点刷新');
        }
      }
      // 公用账本不让接着查：别的看板 / 别的标签页被拦过大家一起停着，或者这一阵（三个看板加起来）查得够多了
      if (stats.gateLeft > 0) {
        const till = fmtClock(Math.floor(stats.gateUntil / 1000), data.tz).slice(0, 5);
        notes.push(stats.gateWhy === 'hold' ?
          '交易发货单这个接口之前被 WMS 要求过滑块验证，所有看板先停查到 ' + till + '，到点自动再试（还有 ' + stats.gateLeft + ' 张拣选单没查）；做完验证想马上查，把上面的勾去掉再勾上，再点刷新' :
          '这一阵出库单查得够多了，还有 ' + stats.gateLeft + ' 张拣选单留到 ' + till + ' 以后再查（查太快 WMS 会要求滑块验证）；急着看哪一张，点它卡片上的「待查」');
      }
      if (stats.pkgLeft > 0) notes.push('还有 ' + stats.pkgLeft + ' 张拣选单的出库单没查（一次最多 ' + CONFIG.pkg.maxCalls + ' 个请求），下次刷新接着查');
      if (stats.pkgPartial > 0) notes.push('有 ' + stats.pkgPartial + ' 张拣选单的出库单没拉全，单数可能偏少');
      if (stats.revFail) notes.push('复核任务没查全，WMS 返回错误：' + stats.revFail + '；卡片上是已经查到的部分');
      if (stats.revLeft > 0) notes.push('还有 ' + stats.revLeft + ' 个包裹的复核任务没查（一次最多 ' + CONFIG.review.maxCalls + ' 个请求），下次刷新接着查');
      if (stats.revMissing > 0) notes.push('复核任务可能漏了 ' + stats.revMissing + ' 条，个别卡片的已复核数可能偏少');
      if (!data.pickTasks.ok) notes.push('拣选任务没查到（' + data.pickTasks.reason + '），拣选中的卡片上已拣单数看的是拣选单自己的数');
      if (data.taskMissing > 0) notes.push('拣选任务可能漏了 ' + data.taskMissing + ' 条');
      if (data.pickTruncated) notes.push('拣选单太多，只拉了前 ' + (CONFIG.pick.maxPages * CONFIG.pick.pageSize) + ' 张');
      if (b.gone.length) notes.push('接口另外带回了 ' + b.gone.length + ' 张不在看板范围里的拣选单（' + b.gone.slice(0, 3).map((g) => g.pickNo + ' ' + g.statusText).join('、') + '），没有显示');
      if (notes.length) msg += '\n注意：' + notes.join('；') + '。';
      const runKind = notes.filter((n) => n.indexOf('不在看板范围里') < 0).length ? 'warn' : 'ok';
      setStatus(runKind, msg);
      watch.last = { at: Date.now(), kind: runKind, calls: run.calls, text: msg.split('\n')[0], verify: false, login: false };
    } catch (err) {
      const cancelled = err && err.code === 'CANCELLED';
      if (err && err.code === 'API') state.lastError = { at: Date.now(), step: run.step, path: err.path, code: err.apiCode, text: err.detail, raw: err.raw, picks: [] };
      // 拣选单 / 任务列表本身被要求滑块验证：自动刷新先停，免得隔几分钟又去撞一次
      if (err && err.verify) state.autoHold = true;
      setStatus(cancelled ? 'idle' : 'err', errorText(err) + (!cancelled && run.step ? '\n出错的那一步：' + run.step + '（已发 ' + run.calls + ' 个请求）' : '') +
        (loaded ? '\n卡片已经是这一次的结果，只是应出库日期 / 复核明细没查完，再点「刷新」会接着查。' : (state.board ? '\n下面仍是上一次的结果。' : '')));
      watch.last = { at: Date.now(), kind: cancelled ? 'stop' : 'err', calls: run.calls, text: errorText(err), verify: !!(err && err.verify),
        login: !!err && (err.code === 'HTTP' || err.code === 'PARSE') };
    } finally {
      saveStores(); // 中途出错也把已经查到的出库单结果记下来，下次不用重查
      state.run = null;
      setRunning(false);
      state.autoOwn = Date.now(); // 下一次自动刷新从这一次刷完算起（没刷成、被停掉的也算试过一次）
      scheduleAuto();
      if (state.board) render();
    }
  }

  // 只查一张拣选单，不整个刷新：卡片上点「待查」（还没轮到 / 之前没查到）或「重查」（查过了想更新）都走这里。
  // 反查它名下的出库单（应出库日期 + 包裹清单）；它在复核中、又勾了「查复核明细」的话，再把它的复核任务查一遍。
  // fresh = 重查：这一张已经记住的复核任务也丢掉重查。没查成时卡片上原来的数不动。
  // 这是人点的：不看公用账本（gate）让不让查，照查，只是照样记一笔；查成了说明接口是通的，账本上停着的也跟着解除
  async function lookupOne(pickNo, fresh) {
    if (state.run || !state.data || !state.board) return; // 正在刷新时不插队
    const card = state.board.cards.find((c) => c.pickNo === pickNo);
    if (!card) return;
    const run = { cancelled: false, calls: 0, step: (fresh ? '重查 ' : '查 ') + pickNo + ' 的出库单' };
    state.run = run;
    setRunning(true);
    if (state.autoTimer) { clearTimeout(state.autoTimer); state.autoTimer = null; state.nextAuto = 0; }
    const progress = (text) => { run.step = text; setStatus('loading', '查询中：' + text + '（已发 ' + run.calls + ' 个请求）'); };
    progress(run.step);
    try {
      const call = caller(run);
      const res = await collectOrders(pkgFetch(call, true), pickNo);
      const at = Date.now();
      const codes = cancelStatusCodes();
      state.due.set(pickNo, Object.assign(dueSummary(res.list, state.data.tz, codes), { at }));
      state.pkg.set(pickNo, Object.assign(pkgList(res.list, codes), { at }));
      state.pkgErr.delete(pickNo);
      // 这个接口能查了：之前因为滑块验证 / 连着报错停下的，顺便解除
      state.pkgPause = null;
      if (fresh) [state.rev, state.live, state.revAt].forEach((m) => m.delete(pickNo));
      rebuild();
      render();
      let missing = 0;
      if (card.status === 'reviewing' && state.prefs.showRev) {
        const done = state.rev.get(pickNo);
        const need = state.pkg.get(pickNo).pkgs.filter((pkg) => !(done && done.has(pkg)));
        const owner = new Map(need.map((pkg) => [pkg, pickNo]));
        const size = Math.max(1, CONFIG.task.pkgBatch);
        const win = taskWindow(state.data.tz, Math.floor(Date.now() / 1000));
        for (let i = 0; i < need.length; i += size) {
          progress(pickNo + ' 的复核任务 ' + (Math.floor(i / size) + 1) + ' / ' + Math.ceil(need.length / size) + ' 批');
          const chunk = need.slice(i, i + size);
          const r = await collectTasks((body) => call(CONFIG.task.apiPath, body), chunk, win, null, CONFIG.task.recheckTypes, '复核任务', size);
          missing += r.missing;
          applyRecheck(chunk, r.tasks, owner);
          rebuild();
          render();
        }
        state.revAt.set(pickNo, Date.now());
        rebuild();
      }
      setStatus('ok', '已' + (fresh ? '重查 ' : '查 ') + pickNo + '（只查了这一张，发了 ' + run.calls + ' 个 WMS 请求）' +
        (res.complete ? '' : '，出库单没拉全，单数可能偏少') + (missing > 0 ? '，复核任务可能漏了 ' + missing + ' 条' : '') + '。其他卡片没动，要更新点「刷新」。');
    } catch (err) {
      const cancelled = err && err.code === 'CANCELLED';
      if (err && err.code === 'API') {
        state.lastError = { at: Date.now(), step: run.step, path: err.path, code: err.apiCode, text: err.detail, raw: err.raw, picks: [pickNo] };
        if (err.verify) state.pkgPause = { until: verifyUntil(), text: err.detail, verify: true };
        else state.pkgErr.set(pickNo, { at: Date.now(), text: err.detail });
      }
      setStatus(cancelled ? 'idle' : 'err', err && err.verify ? verifyText(err.detail, state.pkgPause.until) + '。' :
        errorText(err) + (cancelled ? '' : '\n出错的那一步：' + run.step + '。这张卡片上原来的数没动。'));
    } finally {
      saveStores();
      state.run = null;
      setRunning(false);
      scheduleAuto();
      if (state.board) { rebuild(); render(); }
    }
  }

  function open() {
    ov.classList.add('on');
    whEl.textContent = stored('WAREHOUSE_NAME');
    // 第一次打开直接查。之后再打开先显示上次结果；设了自动刷新、这个标签页的数又已经过了该刷的时间，
    // scheduleAuto 会马上补刷一次（用户 2026-12-10 要的），没过就把「下次自动刷新」的时间对一下
    if (!state.board && !state.run) start();
    else { scheduleAuto(); if (state.board && !state.run) render(); }
  }

  function close() {
    ov.classList.remove('on');
    scheduleAuto();
  }

  tab.addEventListener('click', open);
  closeBtn.addEventListener('click', close);
  runBtn.addEventListener('click', () => { state.autoHold = false; start(); });
  stopBtn.addEventListener('click', () => { if (state.run) { state.run.cancelled = true; setStatus('loading', '正在停止…'); } });
  autoSel.addEventListener('change', () => { state.prefs.auto = num(autoSel.value); savePrefs(); scheduleAuto(); if (state.board) render(); });
  // 页面从后台回到前台：定时器可能被浏览器压慢过、电脑可能睡过一觉，重新对一下表，过了点的马上刷
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !state.run) { scheduleAuto(); if (state.board && ov.classList.contains('on')) render(); } });
  qInput.addEventListener('input', () => { state.filter.q = qInput.value; render(); });
  // 两个勾查的是同一个接口：重新勾任何一个，都把因为滑块验证 / 连着报错停下的解除，报过错的也重新查。
  // 公用账本上「被拦过大家一起停着」的也一起解除（gate.clear）：人做完滑块验证了，别的看板、别的标签页也不用再等
  revBox.addEventListener('change', () => { state.prefs.showRev = revBox.checked; state.pkgPause = null; state.pkgErr.clear(); if (revBox.checked) gate.clear(); savePrefs(); if (state.board) render(); });
  dueBox.addEventListener('change', () => { state.prefs.showDue = dueBox.checked; state.pkgPause = null; state.pkgErr.clear(); if (dueBox.checked) gate.clear(); savePrefs(); if (state.board) render(); });
  setRunning(false);

  // 不发请求，每分钟按当前时间重算一次「已经多久了」
  setInterval(() => {
    if (ov.classList.contains('on') && state.data && !state.run) { rebuild(); render(); }
  }, 60000);

  // 主要给调试和模拟页用
  PAGE.__ttpSingleBoard = {
    open, close, refresh: start,
    getBoard: () => state.board,
    getData: () => state.data,
    getLastError: () => state.lastError, // 最近一次 WMS 报错：哪一步、哪个接口、编码、原话和原始返回
    setFilter: (f) => {
      Object.assign(state.filter, f || {});
      state.filter.status = new Set((f && f.status) || state.filter.status || []);
      state.filter.due = new Set((f && f.due) || state.filter.due || []);
      if (state.board) render();
    },
    config: CONFIG,
  };

  // 登记到页面上，给定时播报用：它每隔一段时间在这个页面里执行一段读卡片的脚本，挨个叫各看板刷新、读出异常卡片，再发到钉钉群。
  // 没有定时播报时，这只是往页面上多挂了一个没人用的对象
  const boardReg = PAGE.__ttpBoards || (PAGE.__ttpBoards = { v: 1, members: {} });
  if (!boardReg.members) boardReg.members = {};
  boardReg.members.single = {
    id: 'single', name: '一单一看板',
    info: () => {
      // 现在有没有哪一步被 WMS 要求滑块验证：拣选单 / 任务列表（整个刷新停了），或反查出库单那一项
      const p = state.pkgPause;
      const verify = state.autoHold ? ((watch.last && watch.last.verify && watch.last.text) || 'WMS 要求做滑块验证')
        : (p && p.verify && Date.now() < p.until ? '反查出库单（应出库日期 / 复核明细）被 WMS 要求做滑块验证（' + p.text + '）' : '');
      // 反查出库单查到哪儿了。left：看板上「复核中」的卡片里还没有包裹清单的张数（只有它们会影响复核的 UPH 异常；只是没查应出库日期的不算）；
      // hold：公用账本上「被拦过大家一起停着」还没到点，就是到点的那个时间（毫秒），否则 0
      const hold = gate.read().hold;
      const lookup = { left: state.board ? state.board.cards.filter((c) => c.status === 'reviewing' && !state.pkg.has(c.pickNo)).length : 0, hold: hold > Date.now() ? hold : 0 };
      return { open: ov.classList.contains('on'), running: !!state.run, dataAt: state.data ? state.data.asOf * 1000 : 0, tz: state.data ? state.data.tz : '', wh: state.data ? state.data.warehouse || '' : '', verify, last: watch.last, lookup };
    },
    // 和点「刷新」一样整个刷一遍；这里正在查的时候不插队
    refresh: async () => { if (state.run) return { busy: true }; await start(); return watch.last; },
    // 现在有哪些异常卡片要播报：按当前时间把卡片重算一遍再挑（正在查的时候不动卡片，用上一次算好的）
    alerts: () => {
      if (!state.data) return [];
      if (!state.run) rebuild();
      return state.board ? buildAlerts(state.board.cards, Math.floor(Date.now() / 1000), alertCfg()) : [];
    },
  };

  // 挂在 <html> 下而不是 <body> 里，页面框架重绘 body 时不会被带走
  document.documentElement.appendChild(host);
})();
