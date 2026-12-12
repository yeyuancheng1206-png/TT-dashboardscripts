// ==UserScript==
// @name         TTP WMS 一单多复核看板
// @namespace    yqn.ttp.multireview
// @version      0.3.6
// @description  在 TikTok WMS 页面内看一单多拣选单的复核进度：一张复核中的拣选单一张卡片，写共多少单、已复核多少单、每个复核员做了几个出库复核任务、多少件、多少单、用了多久，整张单的复核总人时；带各应出库日期还没复核的单数
// @homepageURL  https://github.com/yeyuancheng1206-png/TT-dashboardscripts
// @updateURL    https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-multi-review-board.user.js
// @downloadURL  https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-multi-review-board.user.js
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
  const VERSION = '0.3.6';
  const IN_PAGE = typeof window !== 'undefined' && typeof document !== 'undefined';
  // 脚本申请了油猴的存储权限，这种情况下脚本里的 window 可能是油猴包过一层的，页面真正的 window 是 unsafeWindow。
  // WMS 的签名组件挂在页面自己的 XMLHttpRequest 上，取数必须用 PAGE 上的那个
  const PAGE = IN_PAGE ? ((typeof unsafeWindow !== 'undefined' && unsafeWindow) || window) : null;
  if (IN_PAGE && PAGE.__ttpMultiReview) return;
  // 油猴提供的存储函数。不是通过油猴运行时（直接注入页面）它们不存在，这时记在页面的 localStorage 里
  const gm = {
    get: typeof GM_getValue === 'function' ? GM_getValue : null,
    set: typeof GM_setValue === 'function' ? GM_setValue : null,
  };

  const CONFIG = {
    pick: {
      apiPath: '/api/v1/supply_chain_wms/pc/outbound/list_pick_order_request',
      // 看板上有哪些拣选单：操作类型是「一单多」(60) 的普通拣选单(1)，状态 复核中(701)——用户 2026-12-08 贴的筛选条件。
      // 复核完的（702）不拉，所以复核完的卡片会自己从看板上消失。WMS 里还挂着复核中、但每一单都已复核或已取消的
      // （拣选失败 / 复核失败的异常单不算在里面），看板也不显示（见 reviewDone）
      filter: { pick_order_status: [701], pick_order_op_type: 60, pick_order_type_list: [1], zone_pick_moding_list: [1] },
      pageSize: 50,
      maxPages: 20,
      // 建了超过这么多天的拣选单不显示。2026-12-08 在真 WMS 上看到：54 张复核中的一单多拣选单里，
      // 有 20 张左右是建了 7 天到一个多月的老单（停在复核中没人管），不是现在在作业的。0 = 不按天数藏
      maxAgeDays: 7,
    },
    task: {
      apiPath: '/api/v1/supply_chain_wms/pc/base/task/list_task_batch',
      // 包裹复核任务：按包裹号查，一个包裹一条，带复核员和开始、完成时间。2026-12-08 在真 WMS 上核对过：
      // 一单多的也是这个类型（子类型 pick_before_sorting），任务是播种过程中一批一批建出来的；
      // 没复核的包裹状态是 100、操作人写的是 automation（不是复核员）；出库单取消了的包裹，任务状态是 600
      recheckTypes: ['package_recheck'],
      // 出库复核任务：按拣选单号查。系统把一张拣选单分成若干个出库复核任务（一面播种墙一个，容器号 VRW 开头），一个任务只归一个复核员，
      // 带领取时间、完成时间、应复核 / 已复核件数。复核用时按它算（用户 2026-12-08 定的）。
      // 2026-12-08 在真 WMS 上看了三张拣选单：512 / 470 / 511 单各分成 32 / 30 / 32 个任务（约 16 单一个）；一个请求可以查几张拣选单
      reviewTypes: ['review'],
      reviewOrdersPerTask: 16, // 估一张拣选单有多少个出库复核任务用的：单数 ÷ 16，再加 1。用来把几张拣选单凑成一页（100 条）查
      // 一次查多少个包裹。这个接口同一秒创建的任务翻页会漏，所以让一批正好是一页（每页最多 100），不翻页
      pkgBatch: 100,
      pageSize: 100, // 这个接口每页最多 100，传更大只回 10 条
      lookbackDays: 8, // 任务创建时间：8 天前 0 点 ~ 今天 23:59:59（看板只显示 7 天内建的拣选单）
      maxRepairCalls: 12, // 每批补漏最多再查几次
    },
    pkg: {
      // 交易发货单列表：按拣选单号反查名下的出库单。查一次两样都有了：各应出库日期有多少单（最晚出库时间在仓库时区的日历日，
      // 已取消的不数）、每张出库单的包裹号（pkg_no，靠它查复核任务）。
      // 这个接口自动请求多了 WMS 会要求滑块验证（见下面的 verifyCodes），所以一张拣选单只查一次，结果记在油猴存储里；
      // 想更新某一张，点卡片上的「重查」
      // 反查下来一张出库单都没有的：隔这么久再查一次
      emptyRecheckMinutes: 60,
      apiPath: '/api/v1/supply_chain_wms/pc/outbound/list_consignment_outbound_order',
      pageSize: 500, // 这个接口每页最多 500
      maxPages: 20, // 接口只能翻到第 1 万条
      maxCalls: 60, // 一次刷新最多为它发多少个请求，没查完的下次刷新接着查
      // 「已取消」的出库单状态编码：600（2026-12-03 从 WMS 页面的字典里读到的）。除了这里列的，还会看出库单的 is_cancel 字段
      cancelStatus: [600],
      // 「拣选失败」「复核失败」的出库单状态编码：310、380（2026-12-08 从交易发货单页面自己的脚本里读到的，页面的多语言字典里没有这两个）。
      // 这两种是异常单，另外单独处理，不算正常订单的未复核（用户 2026-12-08 定的）：不数进「未复核」，也不数进总单数；
      // 一张拣选单剩下的全是这两种，就当它复核完了。想恢复成原来的算法，把这里改成 []
      failStatus: [310, 380],
      failNames: { 310: '拣选失败', 380: '复核失败' },
      // 出库单是反查之后才变成失败的，看板不会知道，所以每次刷新另用 1 个请求把全仓现在是这两种状态的出库单查回来
      // （不带拣选单号、只按状态筛；2026-12-08 在真 WMS 上是 44 张，一页就拿全了），按包裹号对上各张拣选单。
      // 2026-12-08 看到的真数据：这些单的包裹复核任务一直停在状态 100（拣选失败的操作人是 automation、已复核件数大于 0；
      // 复核失败的操作人是复核员、已复核件数是 0），少数是 600 或者没有任务——光看复核任务认不出来，只能看出库单状态。
      // 用的就是会要求滑块验证的那个接口，所以自动刷新时两次之间至少隔这么多分钟；手动点「刷新」每次都查（公用账本不让查的时候除外，见下面的 gate）
      failEveryMinutes: 5,
      failMaxPages: 4, // 最多翻几页（一页 500 张）。翻不完时只把查到的标成失败，不把没查到的当成「已经不是失败了」
    },
    review: {
      // 一次刷新最多为复核任务发多少个请求，没查完的下次刷新接着查。一单多的拣选单一张四五百单，
      // 第一次查一张要 5 个左右；查过的包裹只要复核完了就记住不再查，之后每次刷新只查还没复核完的
      maxCalls: 150,
    },
    detail: {
      // 任务明细：按任务号查一个出库复核任务里的每一行（一行是一张出库单里的一个货品，带出库单号、包裹号、状态）。
      // 每个复核员的包裹量从这里数：任务里的出库单去重，看复核完了几张（用户 2026-12-08 定的）。
      // 只能一个任务查一次，全看板近千个任务，所以不自动全查：点卡片上的「查包裹量」才查那一张（用户定的），
      // 查过的记在油猴存储里，已完成的任务不再查；之后每次刷新只补查这些卡片里件数有变化的任务
      apiPath: '/api/v1/supply_chain_wms/pc/base/task/list_task',
      pageSize: 100, // 页面自己用的是每页 10 行；2026-12-08 实测每页 100 行可以，一个任务（三四十行）一个请求拿全
      maxPages: 20,
      clickMaxCalls: 150, // 点一次「查包裹量」最多发多少个请求
      maxCalls: 60, // 一次刷新最多为补查发多少个请求，没查完的下次刷新接着查
    },
    reviewTask: {
      maxCalls: 40, // 一次刷新最多为出库复核任务发多少个请求（三张四五百单的拣选单 1 个请求），没查完的下次刷新接着查
    },
    ui: {
      peopleShown: 8, // 卡片上先列几个复核员，再多的收在「另外 N 人」里，点一下展开
      leftTags: 8, // 还没复核的包裹不超过这么多个时，卡片上直接把它们的容器号列出来
      leftListMax: 30, // 鼠标悬停在「还剩 N 单」上时最多列多少个
    },
    gapMs: 800, // 两次请求之间的间隔
    maxCalls: 400, // 一次刷新最多发多少个请求，超过就停
    // 反查出库单时 WMS 对某一张拣选单报错：记下来接着查别的。连着这么多张都报错就不再查（多半是接口本身有问题）
    failStreak: 3,
    errorRetryMinutes: 10, // 报过错的拣选单过这么久才重查
    pauseMinutes: 30, // 连着 failStreak 张都报错：这一项暂停这么久不查
    // WMS 要求做滑块验证时，接口只回这个编码、没有文字（{"code":10000}，50 毫秒就回）。2026-12-05、12-07 在真 WMS 上都遇到过：
    // 这时打开「交易发货单」页面，页面会弹出「请完成下列验证后继续」的拼图滑块，人拖完之后同样的请求又正常了。
    // 脚本在后台发请求，弹不出滑块，也不该替人过验证：遇到它就立刻停查这一项。
    // 交易发货单接口停多久见下面的 gate（到点自动再试；人做完验证、把勾去掉再勾上就马上接着查）
    verifyCodes: ['10000'],
    // 交易发货单列表这个接口查多了 WMS 会要求滑块验证。三个看板、所有标签页共用一本账（记在页面的 localStorage 里）：
    // 最近 windowMinutes 分钟里一共查了多少（请求数、带回来的出库单行数），到了上限剩下的留到以后的刷新再查；
    // 被要求滑块验证之后，所有看板、所有标签页一起停 holdMinutes 这么久再自动试（连着被拦，一次比一次停得久）。
    // 这几个数是 2026-12-12 先估的（当天实测一口气查两千来行就会被拦），等账本攒几天数再校准
    gate: { windowMinutes: 10, maxCalls: 20, maxRows: 1500, holdMinutes: [20, 40, 80], logKeep: 3000 },
    timeoutMs: 60000,
    // 卡片上的异常口径（用户 2026-12-09 定的），看板标卡片和定时播报用的是同一套。这里是默认值；页面上方可以改，改了记在这台电脑上。
    //   生产异常 = 卡片停在现在这个状态超过 blockHours 小时（卡片上「已 X」那个时间）
    //   UPH 异常 = 某个复核员在这张拣选单上的出库复核任务历时满 minMinutes 分钟、每小时复核的件数低于设定值
    alert: {
      reviewUph: 90, // 复核：某个复核员每小时复核的件数低于这个数就标红
      blockHours: 2, // 停在一个状态超过这么多小时算生产异常
      minMinutes: 10, // 历时不到这么多分钟的不算 UPH
    },
    autoMinutes: [0, 3, 5, 10, 15], // 自动刷新可选的间隔，0 = 关（15 分钟这一档是用户 2026-12-11 要加的）
    bizType: 'FBT',
    fallbackCountry: 'US',
    fallbackTimeZone: 'America/New_York',
  };

  // ---------- 字典 ----------

  const PICK_STATUS = { 300: '已创建', 303: '待拣选', 350: '已分配', 301: '拣选中', 302: '已拣选', 701: '复核中', 702: '复核完成', 600: '拣选取消' };
  // 只有 WMS 里是「复核中」的拣选单上看板
  const SHOWN = { 701: true };
  const TASK_DONE = [500, 510]; // 已完成 / 异常完成
  // 出库单取消后，包裹的复核任务状态变成 600（2026-12-08 从真数据对出来的：唯一一张已取消的出库单，它的任务正是 600）
  const TASK_CANCEL = [600];
  // 卡片的状态。WMS 里都是「复核中」，看板上按有没有包裹开始复核分成两种
  const STATUS = [
    { key: 'waitreview', text: '待复核', desc: 'WMS 里拣选单已经是「复核中」，但还没有包裹开始复核' },
    { key: 'reviewing', text: '复核中', desc: '已经开始复核：已复核多少单、还剩哪些没复核、复核总人时、每个复核员做了几个任务多少件用了多久' },
  ];
  const STATUS_BY = {};
  STATUS.forEach((s, i) => { s.order = i; STATUS_BY[s.key] = s; });
  const SOW_MODE = { auto: '自动播种', manual: '人工播种', none: '无需播种', unknown: '' };

  // ---------- 纯计算（不碰页面，Node 下可单独测） ----------

  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const two = (n) => String(n).padStart(2, '0');
  const doneSt = (st) => TASK_DONE.indexOf(num(st)) >= 0;
  const cancelSt = (st) => TASK_CANCEL.indexOf(num(st)) >= 0;
  const doingSt = (st) => num(st) >= 250 && num(st) < 500; // 已领取、处理中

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

  // 播种方式：以「自动播种」那一列为准，空了再看拣选类型（1 先拣后分+人工播种 / 2 无需播种 / 3 先拣后分+自动播种）
  function sowModeOf(p) {
    const key = String(p.auto_rebin_key || '');
    if (/^AutoRebin/i.test(key)) return 'auto';
    if (/^Manual/i.test(key)) return 'manual';
    const m = num(p.picking_mode);
    return m === 3 ? 'auto' : (m === 1 ? 'manual' : (m === 2 ? 'none' : 'unknown'));
  }

  // 出库单算不算已取消：is_cancel 字段为真，或者状态编码在「已取消」的编码里
  function isCancelled(o, cancelCodes) {
    if (o.is_cancel === true || o.is_cancel === 1 || o.is_cancel === 'true') return true;
    return !!cancelCodes && cancelCodes.has(num(o.outbound_status));
  }

  // 出库单是不是「拣选失败 / 复核失败」这类异常单：是就返回它的状态编码，不是返回 0
  function failCode(o, failCodes) {
    const st = num(o && o.outbound_status);
    return failCodes && failCodes.has(st) ? st : 0;
  }
  const failName = (code) => (CONFIG.pkg.failNames && CONFIG.pkg.failNames[code]) || ('状态 ' + code);

  // 一张拣选单名下的出库单 → 要复核的包裹号。已取消的出库单不算，只记个数。
  // dayOf：包裹号 → 它那张出库单的应出库日期（仓库时区的日历日；没有应出库时间的是空字符串）
  // fail：包裹号 → 状态编码，出库单现在是拣选失败 / 复核失败的那些（它们也在 pkgs 里）
  function pkgList(orders, cancelCodes, tz, failCodes) {
    const pkgs = [];
    const dayOf = new Map();
    const fail = new Map();
    let cancelled = 0;
    let noPkg = 0;
    (orders || []).forEach((o) => {
      if (isCancelled(o, cancelCodes)) { cancelled++; return; }
      const fc = failCode(o, failCodes);
      const no = String(o.pkg_no || '').trim();
      // 没有包裹号的出库单没法查复核任务；它要是本来就是失败的异常单，反正不算，不用记
      if (!no) { if (!fc) noPkg++; return; }
      if (dayOf.has(no)) return;
      dayOf.set(no, tz ? dayKey(o.latest_ob_time, tz) : '');
      pkgs.push(no);
      if (fc) fail.set(no, fc);
    });
    return { pkgs, dayOf, fail, cancelled, noPkg, rows: (orders || []).length };
  }

  // 看板记一张拣选单的包裹不记整份清单，只记：一共多少个（total）、其中还没复核完的是哪些（left）、
  // 出库单是拣选失败 / 复核失败的是哪些（fail：包裹号 → 状态编码，这些不在 left 里，不算未复核）。
  // 复核完的包裹不会再变，查到一个就把它算进汇总（见 foldBatch）、从 left 里拿掉，以后不再查
  // day：还没复核完的（含失败的）包裹各自的应出库日期（包裹号 → 日期），用来数「各应出库日期还有多少单没复核」
  function pkgInfo(orders, cancelCodes, at, tz, failCodes) {
    const l = pkgList(orders, cancelCodes, tz, failCodes);
    return { total: l.pkgs.length, left: new Set(l.pkgs.filter((p) => !l.fail.has(p))), fail: l.fail, day: l.dayOf,
      cancelled: l.cancelled, noPkg: l.noPkg, rows: l.rows, at: num(at) };
  }

  // 把「现在全仓哪些包裹的出库单是拣选失败 / 复核失败」对到一张拣选单上。failed：包裹号 → 状态编码。
  // 还没复核的包裹出库单变成失败了：从 left 挪到 fail；原来失败的现在不在名单里了（处理好了、又成了正常单）：挪回 left，
  // 之后和别的没复核的包裹一样去查复核任务。addOnly：名单没拉全时只往 fail 里加，不往回挪。返回动了几个
  function applyFailed(info, failed, addOnly) {
    if (!info || !failed) return 0;
    if (!info.fail) info.fail = new Map();
    let moved = 0;
    Array.from(info.left).forEach((pkg) => {
      const code = failed.get(pkg);
      if (!code) return;
      info.left.delete(pkg);
      info.fail.set(pkg, code);
      moved++;
    });
    Array.from(info.fail.keys()).forEach((pkg) => {
      const code = failed.get(pkg);
      if (code) { if (info.fail.get(pkg) !== code) { info.fail.set(pkg, code); moved++; } return; }
      if (addOnly) return;
      info.fail.delete(pkg);
      info.left.add(pkg);
      moved++;
    });
    return moved;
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

  // 一张卡片上还没复核的单有哪些应出库日期。复核完的单对这个看板来说已经完成了，不算（用户 2026-12-08 定的）。
  // 还没查过的拣选单、没有应出库时间的单，归到「未查到」
  const DUE_NONE = 'none';
  function dueKeys(c) {
    const r = c.review;
    const keys = r && r.leftDays ? r.leftDays.map((x) => x.day) : [];
    if (!r || r.leftNoDate > 0 || !keys.length) keys.push(DUE_NONE);
    return keys;
  }

  // 复核任务只留用得上的几项：包裹号、复核员、状态、开始时间（领取时间差不多就是开始）、完成时间、
  // 包裹所在的容器（一个包裹一个，WB 开头）、应复核 / 已复核件数
  const lite = (t) => ({
    pkg: String(t.releated_order_no || ''), op: String(t.operator || '').trim(), st: num(t.status),
    s: num(t.start_time) || num(t.fetch_time), f: num(t.finish_time),
    cont: String(t.container_code || '').trim(), eq: num(t.expected_qty), aq: num(t.actual_qty),
  });

  // 一个包裹万一有不止一条复核任务：已完成的优先，其次正在复核的，再其次还没开始的，最后才是已取消的；同一档里取时间最新的
  function bestByPkg(tasks) {
    const best = new Map();
    const rank = (x) => (doneSt(x.st) ? 3 : (cancelSt(x.st) ? 0 : (doingSt(x.st) ? 2 : 1)));
    (tasks || []).forEach((t) => {
      const x = lite(t);
      if (!x.pkg) return;
      const old = best.get(x.pkg);
      if (!old || rank(x) > rank(old) || (rank(x) === rank(old) && Math.max(x.s, x.f) > Math.max(old.s, old.f))) best.set(x.pkg, x);
    });
    return best;
  }

  // 一张拣选单已复核包裹的汇总：n 已复核多少个、每个复核员多少个和各自的第一个 / 最后一个时间；
  // late：出库单是反查之后才取消的包裹数（从复核任务的状态看出来的），这些不算在总数里
  function newAgg() {
    return { n: 0, abnormal: 0, first: 0, last: 0, late: 0, people: new Map() };
  }

  function foldDone(agg, t) {
    agg.n++;
    if (t.st === 510) agg.abnormal++;
    const s = t.s || t.f;
    const f = t.f || t.s;
    if (s && (!agg.first || s < agg.first)) agg.first = s;
    if (f > agg.last) agg.last = f;
    const name = t.op || '（没记复核员）';
    let p = agg.people.get(name);
    if (!p) { p = { name, n: 0, first: 0, last: 0 }; agg.people.set(name, p); }
    p.n++;
    if (s && (!p.first || s < p.first)) p.first = s;
    if (f > p.last) p.last = f;
  }

  // 把一批包裹查回来的复核任务记进去。maps：{ pkg, agg, live }，都是「拣选单号 → …」；chunk：这一批查了哪些包裹；
  // owner：包裹号 → 拣选单号。复核完的算进汇总并从 left 里拿掉；任务已取消的从总数里扣掉；
  // 还没复核完的记在 live 里（包裹号 → 最近一次查到的任务），下次接着查
  function foldBatch(maps, chunk, tasks, owner) {
    const best = bestByPkg(tasks);
    (chunk || []).forEach((pkg) => {
      const pickNo = owner.get(pkg);
      const info = pickNo ? maps.pkg.get(pickNo) : null;
      if (!info || !info.left.has(pkg)) return;
      let live = maps.live.get(pickNo);
      if (!live) { live = new Map(); maps.live.set(pickNo, live); }
      const t = best.get(pkg);
      if (!t) { live.delete(pkg); return; } // 这个包裹现在没有复核任务（还没播出来）
      if (!doneSt(t.st) && !cancelSt(t.st)) { live.set(pkg, t); return; }
      let agg = maps.agg.get(pickNo);
      if (!agg) { agg = newAgg(); maps.agg.set(pickNo, agg); }
      if (doneSt(t.st)) foldDone(agg, t);
      else agg.late++;
      info.left.delete(pkg);
      if (info.day) info.day.delete(pkg);
      live.delete(pkg);
    });
  }

  // 还没复核的一个包裹现在是什么情况
  function leftDesc(x) {
    if (!x.st) return '没查到复核任务';
    if (doingSt(x.st)) return '正在复核' + (x.op ? '（' + x.op + '）' : '');
    if (x.aq > 0) return '已复核 ' + x.aq + ' / ' + x.eq + ' 件';
    return '还没复核' + (x.eq ? '（' + x.eq + ' 件）' : '');
  }

  // 一张拣选单的复核情况：已复核多少、每个复核员复核了多少、第一个到最后一个包裹用了多久。
  // info：包裹的总数和还没复核完的（pkgInfo 的结果）；agg：已复核包裹的汇总；live：包裹号 → 还没完成的复核任务（最近一次查到的）；
  // queried：还没复核完的那些包裹，这一轮查全了没有
  // 时长（用户 2026-12-07 定的）：第一个包裹开始复核 → 最后一个已复核包裹完成；整张拣选单算一个，每个复核员各算一个
  function reviewSummary(info, agg, live, nowSec, queried) {
    const a = agg || newAgg();
    let doing = 0;
    let partial = 0;
    let noTask = 0;
    const leftList = [];
    const byDay = new Map(); // 还没复核的单：应出库日期 → 几单
    let leftNoDate = 0;
    info.left.forEach((pkg) => {
      const day = (info.day && info.day.get(pkg)) || '';
      if (day) byDay.set(day, (byDay.get(day) || 0) + 1);
      else leftNoDate++;
      const t = live && live.get(pkg);
      if (!t) noTask++;
      else if (doingSt(t.st)) doing++;
      else if (t.aq > 0) partial++;
      leftList.push({ pkg, cont: t ? t.cont : '', st: t ? t.st : 0, op: t ? t.op : '', eq: t ? t.eq : 0, aq: t ? t.aq : 0 });
    });
    // 正在复核的排前面，其次复核了一部分的，再其次有任务还没动的，没任务的排最后；同一档按容器号
    const rank = (x) => (doingSt(x.st) ? 0 : (x.aq > 0 ? 1 : (x.st ? 2 : 3)));
    leftList.sort((x, y) => rank(x) - rank(y) || x.cont.localeCompare(y.cont) || x.pkg.localeCompare(y.pkg));
    const people = Array.from(a.people.values())
      .map((p) => ({ name: p.name, n: p.n, first: p.first, last: p.last, span: p.first && p.last ? Math.max(0, p.last - p.first) : 0 }))
      .sort((x, y) => y.n - x.n || (x.first || Infinity) - (y.first || Infinity) || x.name.localeCompare(y.name));
    // 出库单是拣选失败 / 复核失败的：不算未复核，也不算进总数（用户 2026-12-08 定的），只在卡片上单独写一句
    const failBy = new Map();
    const failList = [];
    (info.fail || new Map()).forEach((code, pkg) => { failBy.set(code, (failBy.get(code) || 0) + 1); failList.push({ pkg, code, name: failName(code) }); });
    failList.sort((x, y) => x.code - y.code || x.pkg.localeCompare(y.pkg));
    return {
      total: Math.max(0, info.total - a.late - failList.length), reviewed: a.n, left: info.left.size, doing, partial, abnormal: a.abnormal,
      failed: failList.length, failList: failList.slice(0, CONFIG.ui.leftListMax),
      failBy: Array.from(failBy.entries()).sort((x, y) => x[0] - y[0]).map((e) => ({ code: e[0], name: failName(e[0]), n: e[1] })),
      // 还没复核的单各应出库日期有几单（按日期从早到晚）；leftNoDate：其中没有应出库时间的
      leftDays: Array.from(byDay.entries()).sort((x, y) => (x[0] < y[0] ? -1 : 1)).map((e) => ({ day: e[0], n: e[1] })), leftNoDate,
      // 查过复核任务之后还是没有任务的包裹数；没查全时不算数
      noTask: queried ? noTask : 0,
      // 已取消的：反查出库单时就已经取消的 + 之后才取消的（late）
      cancelled: num(info.cancelled) + a.late, late: a.late, noPkg: num(info.noPkg), rows: num(info.rows),
      first: a.first, last: a.last, span: a.first && a.last ? Math.max(0, a.last - a.first) : 0,
      sinceLast: a.last ? Math.max(0, nowSec - a.last) : 0,
      people, leftList: leftList.slice(0, CONFIG.ui.leftListMax), at: num(info.at), queried: !!queried,
    };
  }

  // 出库复核任务只留用得上的几项：s = 领取时间，f = 完成时间，cont = 播种墙的容器号，eq / aq = 应复核 / 已复核件数
  const liteRv = (t) => ({
    no: String(t.task_batch_no || ''), pick: String(t.releated_order_no || ''), op: String(t.operator || '').trim(), st: num(t.status),
    s: num(t.fetch_time) || num(t.start_time), f: num(t.finish_time), cont: String(t.container_code || '').trim(),
    eq: num(t.expected_qty), aq: num(t.actual_qty),
  });

  // 一个出库复核任务现在的样子：状态 + 已复核件数。明细是按这个样子查的；之后它变了，记着的明细就过期了，要重查
  const taskSig = (t) => t.st + ':' + t.aq;

  // 一个出库复核任务的明细（一行是一张出库单里的一个货品）→ 这个任务里一共几张出库单、复核完了几张。
  // 用户 2026-12-08 定的：出库单去重，看完成数量。一张出库单的每一行都完成了才算复核完；已取消的行不算，整张都取消的出库单不计入
  function detailSummary(rows) {
    const by = new Map();
    let lines = 0;
    (rows || []).forEach((x) => {
      const no = String(x.source_order_no || x.operate_unit_code || '').trim();
      if (!no) return;
      lines++;
      let o = by.get(no);
      if (!o) { o = { live: 0, done: 0 }; by.set(no, o); }
      const st = num(x.status);
      if (cancelSt(st)) return;
      o.live++;
      if (doneSt(st)) o.done++;
    });
    let orders = 0;
    let done = 0;
    by.forEach((o) => { if (!o.live) return; orders++; if (o.done === o.live) done++; });
    return { lines, orders, done };
  }

  // 一张拣选单的出库复核任务 → 每个复核员的用时、整张单的复核总人时（用户 2026-12-08 定的）：
  //   一个任务的用时 = 完成 − 领取；每个复核员 = 他在这张单上已完成的任务用时相加；整张单 = 所有已完成任务用时相加（总人时）。
  // 任务缺一两件货就会一直挂着，挂了很久才完成的也照原样加进去（真数据里见过挂 9 小时的；问过用户，定的是全部照原样相加）。
  // 还没完成的任务没有完成时间，不加进合计（这一条是我定的），单独记：几个、从领取到现在一共多久。
  // 还没人领取的任务，上面写的操作人不是复核员，只记个数。
  // details：任务号 → { sig, orders, done }，查过明细的任务才有（见 detailSummary）。有的话顺带数出每个复核员的包裹量：
  // orders = 他的任务里一共几张出库单，ordersDone = 复核完了几张，detTasks = 他有几个任务查过明细，stale = 其中几个查完之后任务又变了
  function reviewTime(tasks, nowSec, details) {
    const people = new Map();
    const out = { tasks: 0, done: 0, doing: 0, idle: 0, sec: 0, doingSec: 0, qty: 0, eq: 0, claimed: 0, detTasks: 0, stale: 0, orders: 0, ordersDone: 0, list: [], people: [] };
    (tasks || []).forEach((t) => {
      if (cancelSt(t.st)) return;
      out.tasks++;
      if (!t.s) { out.idle++; return; }
      const name = t.op || '（没记复核员）';
      let p = people.get(name);
      if (!p) { p = { name, tasks: 0, done: 0, doing: 0, sec: 0, doingSec: 0, qty: 0, eq: 0, detTasks: 0, stale: 0, orders: 0, ordersDone: 0, list: [] }; people.set(name, p); }
      const fin = doneSt(t.st) && t.f > 0;
      const dur = Math.max(0, (fin ? t.f : nowSec) - t.s);
      const d = details && details.get ? details.get(t.no) : null;
      const stale = !!d && d.sig !== taskSig(t);
      const item = { no: t.no, cont: t.cont, op: name, s: t.s, f: fin ? t.f : 0, dur, eq: t.eq, aq: t.aq, orders: d ? d.orders : null, ordersDone: d ? d.done : null, stale };
      p.tasks++;
      p.qty += t.aq;
      p.eq += t.eq;
      p.list.push(item);
      out.claimed++;
      out.qty += t.aq;
      out.eq += t.eq;
      out.list.push(item);
      if (d) {
        p.detTasks++; p.orders += d.orders; p.ordersDone += d.done;
        out.detTasks++; out.orders += d.orders; out.ordersDone += d.done;
        if (stale) { p.stale++; out.stale++; }
      }
      if (fin) { p.done++; p.sec += dur; out.done++; out.sec += dur; }
      else { p.doing++; p.doingSec += dur; out.doing++; out.doingSec += dur; }
    });
    people.forEach((p) => p.list.sort((a, b) => a.s - b.s || a.cont.localeCompare(b.cont)));
    out.list.sort((a, b) => b.dur - a.dur || a.cont.localeCompare(b.cont)); // 用时长的在前
    // 件数多的在前
    out.people = Array.from(people.values()).sort((a, b) => b.qty - a.qty || b.sec - a.sec || a.name.localeCompare(b.name));
    return out;
  }

  // 一个出库复核任务的明细，翻页拉完（一般三四十行，一页就够）
  async function collectDetail(fetchPage, taskNo) {
    const size = CONFIG.detail.pageSize;
    const rows = [];
    let pages = 1;
    let calls = 0;
    for (let page = 1; page <= pages && page <= CONFIG.detail.maxPages; page++) {
      const data = await fetchPage({ task_batch_no: taskNo, pagination: { page, size } });
      calls++;
      const list = data.task_list || [];
      list.forEach((x) => rows.push(x));
      const pg = data.pagination || {};
      const total = num(pg.total);
      pages = num(pg.total_page) || (total ? Math.ceil(total / size) : (list.length >= size ? page + 1 : page));
      if (!list.length) break;
    }
    return { rows, calls };
  }

  // 查出库复核任务时，一个请求放哪几张拣选单：按单数估任务数，凑到一页（100 条）左右。list：[{ pickNo, orders }]
  function reviewGroups(list) {
    const per = Math.max(1, CONFIG.task.reviewOrdersPerTask);
    const size = CONFIG.task.pageSize;
    const groups = [];
    let cur = [];
    let est = 0;
    (list || []).forEach((x) => {
      const e = Math.ceil(num(x.orders) / per) + 1;
      if (cur.length && est + e > size) { groups.push(cur); cur = []; est = 0; }
      cur.push(x.pickNo);
      est += e;
    });
    if (cur.length) groups.push(cur);
    return groups;
  }

  // 一张拣选单算不算已经复核完：名下每一单要么已复核、要么已取消（用户 2026-12-08 定的）。
  // 拣选失败 / 复核失败的出库单是异常单，另外单独处理，不算正常订单的未完成（用户 2026-12-08 定的）：剩下的全是这种，也算复核完。
  // 这种拣选单在 WMS 里常常还一直挂着「复核中」（多半是因为有取消的、失败的出库单），看板把它当成复核完成，不再显示。
  // 判断要等反查过出库单、包裹的复核任务也查过：没有还没复核完的包裹了（复核完的、取消的都已经从 left 里拿掉，失败的记在 fail 里）。
  // 有出库单没有包裹号时没法判断，照常显示
  function reviewDone(info) {
    return !!info && info.rows > 0 && info.left.size === 0 && !num(info.noPkg);
  }

  // 存进油猴存储的样子：left 按应出库日期分组存成 { 日期: [包裹号…] }（没有应出库时间的日期是空字符串），
  // fail（拣选失败 / 复核失败的，没有就不存）存成 [[包裹号, 状态编码, 应出库日期]…]，每个复核员存成 [名字, 单数, 第一个, 最后一个]
  function packPick(due, info, agg) {
    const a = agg || newAgg();
    const left = {};
    const dayOf = (pkg) => (info.day && info.day.get(pkg)) || '';
    info.left.forEach((pkg) => { const day = dayOf(pkg); (left[day] = left[day] || []).push(pkg); });
    const pkg = { total: info.total, left, cancelled: info.cancelled, noPkg: info.noPkg, rows: info.rows, at: info.at };
    if (info.fail && info.fail.size) pkg.fail = Array.from(info.fail.entries()).map((e) => [e[0], e[1], dayOf(e[0])]);
    return {
      due: due || null,
      pkg,
      agg: { n: a.n, abnormal: a.abnormal, first: a.first, last: a.last, late: a.late, people: Array.from(a.people.values()).map((p) => [p.name, p.n, p.first, p.last]) },
    };
  }

  // 从存储读回来。存坏了、对不上数的返回 null（当没查过，重查）
  function unpackPick(raw) {
    const d = raw || {};
    const k = d.pkg || {};
    // 0.1.2 以前 left 存的是不带日期的数组：那样的记录不知道每一单的应出库日期，当没查过，重查一次
    if (!num(k.at) || !(num(k.rows) > 0) || !k.left || typeof k.left !== 'object' || Array.isArray(k.left)) return null;
    const info = { total: num(k.total), left: new Set(), fail: new Map(), day: new Map(), cancelled: num(k.cancelled), noPkg: num(k.noPkg), rows: num(k.rows), at: num(k.at) };
    Object.keys(k.left).forEach((day) => {
      (Array.isArray(k.left[day]) ? k.left[day] : []).forEach((x) => { const pkg = String(x); info.left.add(pkg); info.day.set(pkg, day); });
    });
    // 0.3.1 以前没有 fail 这一项：那时失败的出库单都记在 left 里，下次刷新查失败单时会自己挪过来
    (Array.isArray(k.fail) ? k.fail : []).forEach((x) => {
      if (!Array.isArray(x) || !x[0] || !num(x[1])) return;
      const pkg = String(x[0]);
      if (info.left.has(pkg)) return;
      info.fail.set(pkg, num(x[1]));
      info.day.set(pkg, String(x[2] || ''));
    });
    const a = d.agg || {};
    const agg = newAgg();
    agg.n = num(a.n);
    agg.abnormal = num(a.abnormal);
    agg.first = num(a.first);
    agg.last = num(a.last);
    agg.late = num(a.late);
    (Array.isArray(a.people) ? a.people : []).forEach((x) => {
      if (!Array.isArray(x) || x[0] == null) return;
      agg.people.set(String(x[0]), { name: String(x[0]), n: num(x[1]), first: num(x[2]), last: num(x[3]) });
    });
    // 已复核 + 还没复核 + 拣选失败 / 复核失败 + 后来取消 应该正好等于总数；每个复核员的单数加起来应该等于已复核
    let byPeople = 0;
    agg.people.forEach((p) => { byPeople += p.n; });
    if (agg.n + info.left.size + info.fail.size + agg.late !== info.total || byPeople !== agg.n) return null;
    let due = null;
    const u = d.due;
    if (u && Array.isArray(u.days) && num(u.at)) {
      due = { days: u.days.filter((x) => x && x.day).map((x) => ({ day: String(x.day), n: num(x.n) })),
        total: num(u.total), cancelled: num(u.cancelled), noDate: num(u.noDate), rows: num(u.rows), at: num(u.at) };
    }
    return { due, info, agg };
  }

  // ctx：{ due: 各应出库日期的出库单数, pkg: 包裹的总数和还没复核完的, agg: 已复核的汇总, live, revAt, rvt: { at, tasks: 出库复核任务 }, det: 任务号 → 明细的汇总 }
  function buildCard(p, nowSec, tz, ctx) {
    const c = ctx || {};
    const orders = num(p.outbound_order_num);
    const pickEnd = num(p.pick_end_time);
    const review = c.pkg ? reviewSummary(c.pkg, c.agg, c.live, nowSec, !!c.revAt) : null;
    // 开始复核的时间：拣选单上记的；没记的看查到的第一个包裹
    const reviewStart = num(p.review_start_time) || (review ? review.first : 0);
    const status = reviewStart ? 'reviewing' : 'waitreview';
    // 进入现在这个状态的时间，用来算「已经多久了」。还没开始复核的：从拣完算（没有拣完时间就从创建算）
    const since = status === 'reviewing' ? reviewStart : (pickEnd || num(p.create_time));
    const sinceText = status === 'reviewing' ? '开始复核' : (pickEnd ? '拣选完成' : '创建');
    const list = (v) => {
      const out = [];
      (Array.isArray(v) ? v : String(v || '').split(',')).forEach((x) => { const s = String(x || '').trim(); if (s && out.indexOf(s) < 0) out.push(s); });
      return out;
    };
    const sowMode = sowModeOf(p);
    return {
      pickNo: String(p.pick_order_no),
      status,
      statusText: STATUS_BY[status].text,
      sinceText,
      pickStatus: num(p.pick_order_status),
      created: num(p.create_time),
      orders,
      items: num(p.pick_item_num),
      sowMode,
      sowText: SOW_MODE[sowMode],
      containers: list(p.pick_container),
      pickers: list(Array.isArray(p.operator_list) && p.operator_list.length ? p.operator_list : p.operator),
      pickStart: num(p.pick_start_time),
      pickEnd,
      reviewStart,
      review,
      // 复核用时和每个复核员（按出库复核任务算）：{ tasks, done, doing, idle, sec: 总人时, doingSec, qty, claimed, detTasks,
      //   people: [{ name, tasks, done, doing, sec, qty, eq, detTasks, orders, ordersDone, list }], list }，还没查到时是 null
      time: c.rvt ? reviewTime(c.rvt.tasks, nowSec, c.det) : null,
      timeAt: c.rvt ? num(c.rvt.at) : 0,
      // 各应出库日期的出库单数：{ days: [{ day, n }], total, cancelled, noDate, rows, at }，还没查到时是 null
      due: c.due || null,
      since,
      waited: since ? Math.max(0, nowSec - since) : 0,
    };
  }

  // picks：拣选单列表的原始记录；maps：{ due, pkg, agg, live, revAt }，都是「拣选单号 → …」
  function buildBoard(picks, nowSec, tz, maps) {
    const m = maps || {};
    const cut = CONFIG.pick.maxAgeDays > 0 ? nowSec - CONFIG.pick.maxAgeDays * 86400 : 0;
    const cards = [];
    const old = []; // 建了太久的老单：不显示，只记个数
    const gone = []; // 接口带回来、但状态不在看板范围里的（比如复核完成）
    const done = []; // WMS 里还是复核中，但每一单都已复核或已取消的（剩下的只有拣选失败 / 复核失败的异常单也算）：当作复核完成，不显示，只记个数
    (picks || []).forEach((p) => {
      const no = String(p.pick_order_no);
      const st = num(p.pick_order_status);
      if (!SHOWN[st]) { gone.push({ pickNo: no, statusText: PICK_STATUS[st] || String(st) }); return; }
      const created = num(p.create_time);
      if (cut && created && created < cut) { old.push({ pickNo: no, statusText: PICK_STATUS[st], created, orders: num(p.outbound_order_num) }); return; }
      const get = (map) => (map && map.get ? map.get(no) : undefined);
      const info = get(m.pkg);
      if (reviewDone(info)) {
        const a = get(m.agg) || newAgg();
        done.push({ pickNo: no, created, orders: num(p.outbound_order_num), reviewed: a.n, cancelled: num(info.cancelled) + a.late,
          failed: info.fail ? info.fail.size : 0, last: a.last });
        return;
      }
      cards.push(buildCard(p, nowSec, tz, { due: get(m.due), pkg: info, agg: get(m.agg), live: get(m.live), revAt: get(m.revAt), rvt: get(m.rvt), det: m.det }));
    });
    // 同一状态里等得最久的排前面，没有时间的排最后
    cards.sort((a, b) => STATUS_BY[a.status].order - STATUS_BY[b.status].order ||
      (a.since || Infinity) - (b.since || Infinity) || a.pickNo.localeCompare(b.pickNo));
    const counts = {};
    const orderSum = {};
    STATUS.forEach((s) => { counts[s.key] = 0; orderSum[s.key] = 0; });
    cards.forEach((c) => { counts[c.status]++; orderSum[c.status] += c.orders; });
    // 复核明细查全了的那些卡片合起来：已复核多少 / 一共多少
    const known = cards.filter((c) => c.review && c.review.queried && c.review.total > 0);
    return { cards, old, gone, done, counts, orderSum, total: cards.length, orders: cards.reduce((n, c) => n + c.orders, 0),
      known: known.length, reviewed: known.reduce((n, c) => n + c.review.reviewed, 0), reviewTotal: known.reduce((n, c) => n + c.review.total, 0),
      nowSec, tz };
  }

  // 卡片过不过筛选：状态（没选 = 全部）、应出库日期（没选 = 全部；选了几个就看包含其中任意一个的）、
  // 搜索（拣选单号 / 出库复核任务的复核员 / 还没复核的包裹的容器号或包裹号）
  function cardVisible(c, f) {
    if (f.status && f.status.size && !f.status.has(c.status)) return false;
    if (f.due && f.due.size && !dueKeys(c).some((k) => f.due.has(k))) return false;
    const q = String(f.q || '').trim().toLowerCase();
    if (!q) return true;
    const has = (v) => String(v).toLowerCase().indexOf(q) >= 0;
    // 复核员看的是出库复核任务的领取人（卡片上列出来的那些）
    return has(c.pickNo) || (!!c.review && c.review.leftList.some((x) => has(x.cont) || has(x.pkg))) || (!!c.time && c.time.people.some((x) => has(x.name)));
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

  // 这些包裹号名下的任务，types 是任务类型，batchSize 是一个请求放多少个单号
  async function collectTasks(fetchPage, nos, win, onProgress, types, label, batchSize) {
    const wanted = new Set(nos);
    const taskMap = new Map();
    let missing = 0;
    const size = Math.max(1, batchSize || CONFIG.task.pkgBatch);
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

  // 全仓现在是「拣选失败 / 复核失败」的出库单：不带拣选单号、只按状态筛，翻页拉完。
  // 返回 map：包裹号 → 状态编码（接口万一带回了别的状态的单、已取消的、没有包裹号的，都不要）；
  // complete：是不是拉全了——没拉全时不能把「没在名单里」当成「已经不是失败了」
  async function collectFailed(fetchPage, failCodes, cancelCodes) {
    const size = CONFIG.pkg.pageSize;
    const seen = new Set();
    const map = new Map();
    let pages = 1;
    let total = 0;
    let calls = 0;
    for (let page = 1; page <= pages && page <= CONFIG.pkg.failMaxPages; page++) {
      const data = await fetchPage({ status: Array.from(failCodes), pagination: { page, size } });
      calls++;
      const rows = (data.data && data.data.list) || data.list || [];
      const pg = data.pagination || {};
      total = num(pg.total) || total;
      const known = num(pg.total_page) || (total ? Math.ceil(total / size) : 0);
      pages = known || (rows.length >= size ? page + 1 : page);
      rows.forEach((o) => {
        const key = o.consignment_order_no || (page + ':' + seen.size);
        if (seen.has(key)) return;
        seen.add(key);
        const code = failCode(o, failCodes);
        const pkg = String(o.pkg_no || '').trim();
        if (!code || !pkg || isCancelled(o, cancelCodes)) return;
        map.set(pkg, code);
      });
      if (!rows.length) break;
    }
    return { map, calls, rows: seen.size, total: total || seen.size, complete: seen.size >= total };
  }

  // ---------- 卡片上的异常（看板标卡片、定时播报都用这一套） ----------

  // 历时满 minMinutes 分钟才算每小时做多少；不到的返回 null（不算）
  function uphOf(qty, sec, minMinutes) {
    return sec > 0 && sec >= minMinutes * 60 ? qty / (sec / 3600) : null;
  }

  // 一张卡片上的异常。口径是用户 2026-12-09 定的，数在 a 里（CONFIG.alert 是默认值，页面上方可以改）：
  //   生产异常 prod = 卡片停在现在这个状态超过 a.blockHours 小时
  //   UPH 异常 = 某个复核员每小时复核的件数低于设定值。按他在这张单上已完成的出库复核任务算：件数相加 ÷ 用时相加
  //     （用时就是卡片上那个「各任务完成 − 领取，相加」，挂了很久才完成的任务也照原样算在里面——和卡片上显示的用时是同一个数）
  // 返回 { prod, people: 复核员名 → { uph, low, qty 件数, sec 用时, n 几个任务 }, uph: 有没有人偏低 }
  function cardFlags(c, a) {
    const people = new Map();
    ((c.time && c.time.people) || []).forEach((p) => {
      const done = p.list.filter((x) => x.f > 0);
      const sec = done.reduce((n, x) => n + x.dur, 0);
      const qty = done.reduce((n, x) => n + x.aq, 0);
      const u = uphOf(qty, sec, a.minMinutes);
      if (u != null) people.set(p.name, { uph: u, low: u < a.reviewUph, qty, sec, n: done.length });
    });
    let low = false;
    people.forEach((x) => { if (x.low) low = true; });
    return { prod: c.waited > a.blockHours * 3600, people, uph: low };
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
      if (f.prod) {
        add('prod', c.status, c.statusText + '已 ' + durText(c.waited) + '（超过 ' + a.blockHours + ' 小时）' +
          (c.review ? '，复核到 ' + c.review.reviewed + ' / ' + c.review.total + ' 单' : ''));
      }
      f.people.forEach((x, name) => {
        if (x.low) add('uph', 'review', '复核员 ' + name + ' ' + x.n + ' 个任务用了 ' + durText(x.sec) + ' 复核 ' + x.qty + ' 件，每小时 ' + Math.round(x.uph) + ' 件（低于 ' + a.reviewUph + '）', name);
      });
    });
    return out;
  }

  // ---------- 交易发货单接口的公用账本（合流 / 一单多复核 / 一单一三个看板脚本里这一段是一样的） ----------
  // log：最近发过的请求，每条 [时间, 带回来几行, 哪个看板, 是不是被要求滑块验证（1 / 0）]
  // hold：被要求滑块验证之后，所有看板、所有标签页一起停到这个时间；level：连着被拦了几次
  const BOARD_ID = 'multi';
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
    module.exports = { buildAlerts, cardFlags, uphOf, VERSION, CONFIG, STATUS, SHOWN, PICK_STATUS, buildBoard, buildCard, cardVisible, collectPicks, collectTasks, collectOrders, gate,
      pkgList, pkgInfo, dueSummary, dueKeys, DUE_NONE, bestByPkg, newAgg, foldDone, foldBatch, reviewSummary, reviewDone, liteRv, taskSig, detailSummary, collectDetail, reviewTime, reviewGroups, leftDesc, packPick, unpackPick,
      isCancelled, failCode, applyFailed, collectFailed, lite, sowModeOf, dayKey, taskWindow, fmtTime, fmtShort, durText, tieTimes };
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

  // 交易发货单列表的请求都走这里，发一个往公用账本上记一笔：查成了记带回来几行，被要求滑块验证的也记，别的报错不记。
  // byHand：是人在卡片上点的「待查 / 重查」（不是整个看板刷新带出来的）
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

  // 合流看板要是也装着、已经反查过这张拣选单的出库单，直接用它查到的，不再向交易发货单接口发请求（合流看板 0.3.11 起提供，没有就算了）。
  // orders：拣选单上写的出库单数。它查到的比这个数少，说明它查的时候出库单还没挂全，不用。返回 { at: 它什么时候查的, list } 或 null
  function borrowOrders(pickNo, orders) {
    try {
      const m = PAGE.__ttpBoards && PAGE.__ttpBoards.members && PAGE.__ttpBoards.members.merge;
      const r = m && typeof m.orders === 'function' ? m.orders(pickNo) : null;
      return r && Array.isArray(r.list) && r.list.length > 0 && r.list.length >= num(orders) ? r : null;
    } catch (e) {
      return null; // 合流看板那边出了岔子就当它没查过，自己查
    }
  }

  // 一次刷新的第一段：复核中的一单多拣选单。复核明细在卡片出来之后再补
  async function runBoard(run, call, onProgress) {
    const tz = warehouseTz();
    const nowSec = Math.floor(Date.now() / 1000);
    const pk = await collectPicks((body) => call(CONFIG.pick.apiPath, body, { 'agw-js-conv': 'str' }), onProgress);
    return { picks: pk.list, pickTruncated: pk.truncated, tz, whCode: stored('WAREHOUSE_CODE'), asOf: nowSec, warehouse: stored('WAREHOUSE_NAME') };
  }

  // ---------- 界面 ----------

  const UI_CSS = [
    ':host { all: initial; }',
    '* { box-sizing: border-box; font-family: "Segoe UI", "Microsoft YaHei", Arial, sans-serif; }',
    // 平时只露出一条窄边，鼠标移上去才整条滑出，不挡 WMS 表格右侧的操作列。
    // 另外五个脚本的窄边从上往下排在 10% / 26% / 42% / 58% / 74%，这一个放在最上面，紧挨在「一单一看板」（10%）的上方
    // （用户 2026-12-08 要的：原来贴着底边，太靠下）。上面只有屏幕高度的 10% 那么高，屏幕矮的时候放不下五个字加正常的留白，
    // 所以字距（--ls）和上下留白（--p）跟着屏幕高度收放：65px 是五个字的高度，另留 2px 和下面那条窄边隔开
    '.tab { --ls: clamp(0px, calc((10vh - 75px) / 5), 2px); --p: clamp(3px, calc((10vh - 67px - 5 * var(--ls)) / 2), 12px);',
    '  position: fixed; right: 0; top: max(0px, calc(10vh - 67px - 5 * var(--ls) - 2 * var(--p))); z-index: 2147483000; writing-mode: vertical-rl;',
    '  padding: var(--p) 7px var(--p) 14px;',
    '  background: #b4235a; color: #fff; font-size: 13px; letter-spacing: var(--ls); border-radius: 8px 0 0 8px;',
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
    '.hb.pri { background: #b4235a; border-color: #b4235a; font-weight: 600; }',
    '.hb.pri:hover { background: #991d4c; }',
    '.hb:disabled { opacity: 0.4; cursor: default; pointer-events: none; }',
    '.bd { flex: 1; min-height: 0; overflow: auto; padding: 14px 20px 24px; display: flex; flex-direction: column; gap: 14px; }',
    '.st { font-size: 13px; line-height: 1.5; padding: 8px 14px; border-radius: 8px; white-space: pre-line; }',
    '.st.idle { background: #e5e6eb; color: #4e5969; }',
    '.st.loading { background: #e8f3ff; color: #165dff; }',
    '.st.ok { background: #e8ffea; color: #00761c; }',
    '.st.warn { background: #fff7e8; color: #b25e00; }',
    '.st.err { background: #ffece8; color: #c9190c; }',
    '.bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }',
    '.bar input[type=text] { font-size: 13px; padding: 6px 10px; border: 1px solid #c9cdd4; border-radius: 6px; width: 300px; outline: none; background: #fff; color: #1d2129; }',
    '.bar input[type=text]:focus { border-color: #b4235a; }',
    '.bar label { display: flex; align-items: center; gap: 5px; cursor: pointer; user-select: none; }',
    '.bar .sp { margin-left: auto; }',
    // 每种状态一套颜色：--c 主色，--bg 卡片底色，--bd 卡片边线
    '.s-waitreview { --c: #1d6fe0; --bg: #edf4ff; --bd: #c5dbfa; }',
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
    // 异常卡片：醒目的红框，右上角标出是生产异常还是 UPH 异常（用户 2026-12-09 要的）
    '.pc.alert { border: 2px solid #e0241b; border-left: 6px solid var(--c); box-shadow: 0 0 0 3px rgba(224, 36, 27, 0.22); }',
    '.ab { margin-left: auto; padding: 2px 8px; border-radius: 4px; font-size: 12px; font-weight: 700; color: #fff; white-space: nowrap; }',
    '.ab.t-prod { background: #e0241b; }',
    '.ab.t-uph { background: #b4470a; }',
    '.ab + .ab, .ab + .badge { margin-left: 0; }',
    '.uph { font-variant-numeric: tabular-nums; font-weight: 600; color: #4e5969; white-space: nowrap; text-align: right; }',
    '.uph.low { color: #e0241b; font-weight: 700; }',
    '.line .red { color: #e0241b; font-weight: 700; }',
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
    '.meta { display: flex; flex-wrap: wrap; gap: 4px 8px; align-items: center; font-size: 12px; color: #4e5969; }',
    '.meta .tot { font-size: 14px; color: #1d2129; }',
    '.meta .tot b { font-size: 18px; font-variant-numeric: tabular-nums; }',
    '.tag { padding: 1px 7px; border-radius: 4px; background: rgba(0,0,0,0.06); white-space: nowrap; }',
    '.line { font-size: 13px; line-height: 1.5; }',
    '.line b { font-variant-numeric: tabular-nums; }',
    '.line .wt { color: var(--c); font-weight: 700; }',
    '.muted { color: #86909c; }',
    // 进度：大数字 + 进度条
    '.pg { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; font-size: 13px; }',
    '.pg .big { font-size: 22px; font-weight: 700; font-variant-numeric: tabular-nums; color: var(--c); line-height: 1.1; }',
    '.pg .of { font-size: 15px; font-weight: 600; font-variant-numeric: tabular-nums; }',
    '.pg .rest { margin-left: auto; color: #4e5969; }',
    '.pg .rest .lf { color: #c9190c; font-weight: 600; cursor: help; }',
    '.pb { height: 8px; border-radius: 4px; background: rgba(0,0,0,0.08); overflow: hidden; }',
    '.pb > i { display: block; height: 100%; background: var(--c); border-radius: 4px; }',
    // 还没复核的包裹不多时，把它们所在的容器号直接列出来
    '.left { display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: center; font-size: 12px; }',
    '.left .lab { color: #4e5969; margin-right: 2px; }',
    '.lt { padding: 1px 7px; border-radius: 4px; background: #fff; border: 1px solid #f3b0a9; color: #c9190c; font-variant-numeric: tabular-nums; white-space: nowrap; cursor: help; }',
    '.lt.doing { border-color: #f7d7ae; color: #b25e00; }',
    '.lt.hit { outline: 2px solid #f53f3f; outline-offset: 1px; }',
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
    '.rv .more { grid-column: 1 / -1; font-size: 12px; color: #165dff; cursor: pointer; user-select: none; padding: 2px 8px; }',
    '.rv .more:hover { text-decoration: underline; }',
    '.foot { font-size: 12px; color: #86909c; line-height: 1.5; }',
    '.empty { color: #86909c; padding: 30px 8px; text-align: center; font-size: 14px; }',
    '.hint { color: #86909c; font-size: 12px; line-height: 1.6; }',
  ].join('\n');

  const host = document.createElement('div');
  host.id = 'ttp-multi-review-host';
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

  // 记住的选项：自动刷新间隔、要不要查复核明细、收起了哪几种状态
  const PREFS_KEY = 'ttpMultiReviewPrefs';
  function loadPrefs() {
    let saved = {};
    try { saved = JSON.parse(readStore(PREFS_KEY) || '{}') || {}; } catch (e) { /* 存坏了就用默认 */ }
    return { auto: CONFIG.autoMinutes.indexOf(num(saved.auto)) >= 0 ? num(saved.auto) : 0, showRev: saved.showRev !== false,
      collapsed: Array.isArray(saved.collapsed) ? saved.collapsed.filter((k) => !!STATUS_BY[k]) : [],
      alert: alertPrefs(saved.alert) };
  }
  // 页面上方改过的异常口径：只认大于 0 的数，没改过或填得不对的用默认值
  function alertPrefs(saved) {
    const out = {};
    ['reviewUph', 'blockHours'].forEach((k) => { const v = Number(saved && saved[k]); out[k] = Number.isFinite(v) && v > 0 ? v : CONFIG.alert[k]; });
    return out;
  }
  function savePrefs() { writeStore(PREFS_KEY, JSON.stringify(state.prefs)); }

  // data：最近一次刷新拉回来的原始数据；board：按当前时间算好的卡片。下面几个都是「拣选单号 → …」：
  // due：各应出库日期的出库单数；pkg：包裹一共多少个、还没复核完的是哪些——这两样是同一次反查出库单得来的；
  // agg：已复核包裹的汇总（复核完的不会再变，算进去之后不再查）；live：包裹号 → 还没完成的复核任务（最近一次查到的）；
  // revAt：还没复核完的包裹最近一次查全的时间
  const state = {
    run: null, data: null, board: null,
    due: new Map(), pkg: new Map(), agg: new Map(), live: new Map(), revAt: new Map(),
    // rvt：拣选单号 → { at, tasks }，这张拣选单的出库复核任务（算复核用时用）。只记在内存里，每次刷新都重查
    rvt: new Map(),
    // det：任务号 → { pick, sig, orders, done, lines, at }，查过明细的出库复核任务（数包裹量用），记在油猴存储里
    det: new Map(),
    // 反查出库单时报过错的拣选单：拣选单号 → { at, text }
    pkgErr: new Map(), lastError: null,
    // 接口连着报错后暂停查询：{ until, text }；WMS 要求滑块验证时是 { until, text, verify: true }，
    // until 是公用账本里记的那个时间（见 verifyPause），到点自动再试，人重新勾选就马上解除
    pkgPause: null,
    // 最近一次查「拣选失败 / 复核失败的出库单」：{ at, n: 名单里几个包裹, rows, total, complete }，还没查成过是 null
    failed: null,
    // due：选中的应出库日期（'2026-12-05' 这样的日期，或 DUE_NONE = 未查到），空 = 全部
    filter: { status: new Set(), due: new Set(), q: '' },
    prefs: { auto: 0, showRev: true, collapsed: [] },
    expanded: new Set(), // 复核员全部展开了的卡片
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

  // 查到的东西记在油猴存储里：一张拣选单只反查一次出库单，复核完的包裹只查一次；刷新页面、隔天再开也不重查。
  // 已经不在看板上的拣选单每次刷新都会清掉，所以不会越存越多。存的是汇总数和还没复核完的包裹号，不存整份包裹清单
  const STORE_KEY = 'ttpMultiReviewPicks';
  function loadStores() {
    let saved = {};
    try { saved = JSON.parse(readStore(STORE_KEY) || '{}') || {}; } catch (e) { /* 读不到就当没记过 */ }
    Object.keys(saved).forEach((no) => {
      const d = unpackPick(saved[no]);
      if (!d) return;
      state.pkg.set(no, d.info);
      state.agg.set(no, d.agg);
      if (d.due) state.due.set(no, d.due);
    });
  }
  function saveStores() {
    // 还没刷新过（不知道哪些还在看板上）时原样留着，不动存储
    if (!state.board) return;
    const out = {};
    state.pkg.forEach((info, no) => { if (info.rows > 0) out[no] = packPick(state.due.get(no), info, state.agg.get(no)); });
    writeStore(STORE_KEY, JSON.stringify(out));
  }
  loadStores();

  // 任务明细的汇总另存一份：任务号 → [拣选单号, 查的时候任务的样子, 一共几张出库单, 复核完几张, 几行, 什么时候查的]
  const DET_KEY = 'ttpMultiReviewTaskDetail';
  function loadDetStore() {
    let saved = {};
    try { saved = JSON.parse(readStore(DET_KEY) || '{}') || {}; } catch (e) { /* 读不到就当没记过 */ }
    Object.keys(saved).forEach((no) => {
      const x = saved[no];
      if (!Array.isArray(x) || !x[0]) return;
      state.det.set(no, { pick: String(x[0]), sig: String(x[1]), orders: num(x[2]), done: num(x[3]), lines: num(x[4]), at: num(x[5]) });
    });
  }
  function saveDetStore() {
    const out = {};
    state.det.forEach((d, no) => { out[no] = [d.pick, d.sig, d.orders, d.done, d.lines, d.at]; });
    writeStore(DET_KEY, JSON.stringify(out));
  }
  loadDetStore();

  // 毫秒时间戳写成仓库时区的「时:分」
  const clockAt = (ms) => fmtClock(Math.floor(ms / 1000), state.data ? state.data.tz : warehouseTz()).slice(0, 5);

  // 这个标签页的交易发货单请求被要求滑块验证：反查出库单这一项先停。请求发出去的时候已经记进公用账本了（见 pkgFetch），
  // 这里停到账本里记的那个时间，和别的看板、别的标签页一起，到点自动再试。账本记不了（页面存储用不了）就一直停到人把勾去掉再勾上
  const verifyPause = (text) => { const hold = gate.read().hold; return { until: hold > Date.now() ? hold : Infinity, text, verify: true }; };

  // WMS 要求滑块验证时写给人看的话
  function verifyText(detail) {
    const p = state.pkgPause;
    const until = p && p.verify && Number.isFinite(p.until) && p.until > Date.now() ? p.until : 0;
    return '应出库日期和复核明细没查：WMS 要求做滑块验证（' + detail + '）。' +
      (until ? '所有看板先停查这一项到 ' + clockAt(until) + '，到点自动再试。想马上查，请' : '脚本已经停查这一项。请') + '在 WMS 里打开「交易发货单」页面，' +
      '手动拖完弹出的滑块、等页面正常出数据，再回看板把上面「查复核明细」的勾去掉再勾上，然后点刷新';
  }

  const tab = el('div', 'tab', '一单多复核');
  tab.title = '一单多拣选单：复核到第几单、每个复核员复核了多少、还剩哪些没复核';
  const ov = el('div', 'ov');
  const hd = el('div', 'hd');
  const ttl = el('div', 'ttl', '一单多复核看板');
  ttl.title = '版本 ' + VERSION;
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
  qInput.placeholder = '搜 拣选单号 / 复核员 / 没复核的容器号、包裹号';
  const revLab = el('label');
  const revBox = el('input');
  revBox.type = 'checkbox';
  revBox.checked = state.prefs.showRev;
  revLab.append(revBox, document.createTextNode('查复核明细'));
  revLab.title = '勾上后，每张拣选单会多查两步：① 按拣选单反查名下的出库单，拿包裹号和应出库日期（交易发货单接口，一张拣选单 1 个请求，超过 500 单的 2 个；' +
    '查到后记住不再查。这个接口请求多了 WMS 会要求滑块验证，所以几个看板合在一起限量查，一次查不完的留到后面的刷新；合流看板查过的直接用它的）；② 按包裹查复核记录（100 个包裹 1 个请求；已经复核完的包裹记住不再查，之后每次刷新只查还没复核完的）；' +
    '③ 按拣选单查出库复核任务，算每个复核员的任务数、件数、用时（三张四五百单的拣选单 1 个请求，每次刷新都查）。' +
    '每个复核员的包裹量另外要查任务明细，不自动查：点卡片上的「查包裹量」才查那一张。' +
    '不勾就只拉拣选单列表：卡片上只有单数和开始复核的时间';
  const shown = el('span', 'hint sp');
  bar.append(chips, qInput, shown);
  // 第二行：「查不查」的勾，后面是按应出库日期筛选的标签
  const bar2 = el('div', 'bar');
  const dueChips = el('div', 'bar');
  bar2.append(revLab, el('span', 'vsep'), dueChips);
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
  alertReset.title = '改回默认值：复核 ' + CONFIG.alert.reviewUph + '、' + CONFIG.alert.blockHours + ' 小时';
  alertReset.addEventListener('click', () => {
    state.prefs.alert = alertPrefs(null);
    Object.keys(alertBoxes).forEach((k) => { alertBoxes[k].value = String(state.prefs.alert[k]); });
    savePrefs();
    if (state.board) render();
  });
  const alertSum = el('span', 'sp');
  const cfgText = (t) => document.createTextNode(t);
  bar3.append(el('span', 'cl', '异常口径'), cfgText('UPH 异常：复核每小时低于'),
    numBox('reviewUph', '1', '复核 UPH = 某个复核员在这张拣选单上已完成的出库复核任务的件数 ÷ 这些任务的用时（就是卡片上那个用时）。满 ' + CONFIG.alert.minMinutes + ' 分钟才算，低于这个数就标红、算 UPH 异常'),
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
    state.board = buildBoard(d.picks, Math.floor(Date.now() / 1000), d.tz,
      { due: state.due, pkg: state.pkg, agg: state.agg, live: state.live, revAt: state.revAt, rvt: state.rvt, det: state.det });
  }

  // 反查出库单这一步现在是不是停着（滑块验证 / 连着报错），或者这一张报过错
  function lookupTrouble(pickNo) {
    const p = state.pkgPause && Date.now() < state.pkgPause.until ? state.pkgPause : null;
    return (p && p.verify ? p : null) || state.pkgErr.get(pickNo) || p;
  }

  function relookEl(at, tz, pickNo) {
    const again = el('span', 'relook', '重查');
    again.title = '这张拣选单的出库单是 ' + fmtTime(Math.floor(at / 1000), tz) + ' 查的，查到后不再自动重查。点一下把这一张从头重新查一遍' +
      '（出库单 1～2 个请求 + 它全部包裹的复核记录，100 个包裹 1 个请求 + 出库复核任务 1 个请求），不整个刷新';
    again.addEventListener('click', (ev) => { ev.stopPropagation(); lookupOne(pickNo, true); });
    return again;
  }

  // 「待查 / 没查到」这几个字做成能点的：点一下只查这一张拣选单，不用等整个刷新。
  // e：这一张现在为什么没查到（滑块验证 / 报错），没有就是单纯还没轮到
  function askEl(text, e, pickNo) {
    const x = el('span', 'ask', text);
    x.title = (e ? (e.verify ? verifyText(e.text) : 'WMS 返回错误：' + e.text) + '\n\n' : '') +
      '点一下只查这一张拣选单（还没反查过出库单的先反查，1～2 个请求；再查它还没复核完的包裹的复核任务，100 个包裹 1 个请求），不整个刷新。' +
      (e && e.verify ? '请先在 WMS 里做完滑块验证再点。' : '') + '正在刷新的时候点了不起作用，等这一轮查完再点';
    x.addEventListener('click', (ev) => { ev.stopPropagation(); lookupOne(pickNo, false); });
    return x;
  }

  // 卡片上「未复核」那一行：还没复核的单按应出库日期分，一个日期一个小格，写这一天应出库的还有多少单没复核。
  // 过了应出库日期的标红，今天的加深。复核完的单对这个看板来说已经完成了，不在这里数（用户 2026-12-08 定的）
  function dueEl(c, tz, today) {
    const row = el('div', 'due');
    const lab = el('span', 'lab', '未复核');
    lab.title = '还没复核的单按应出库日期分：一个日期一格。已经复核完的、已取消的不算；拣选失败 / 复核失败的异常单也不算';
    row.append(lab);
    const d = c.due;
    const r = c.review;
    if (!r) {
      const e = lookupTrouble(c.pickNo);
      row.append(askEl(e ? (e.verify ? '没查（WMS 要求滑块验证）' : '没查到（WMS 报错）') : '待查', e, c.pickNo));
      return row;
    }
    const totals = {};
    if (d) d.days.forEach((x) => { totals[x.day] = x.n; });
    r.leftDays.forEach((x) => {
      const late = x.day < today;
      const cell = el('span', 'dd' + (late ? ' late' : (x.day === today ? ' today' : '')));
      cell.append(document.createTextNode(x.day.slice(5) + ' '), el('b', '', String(x.n)), document.createTextNode(' 单'));
      cell.title = x.day + ' 应出库的还有 ' + x.n + ' 单没复核' + (totals[x.day] ? '（这一天应出库的一共 ' + totals[x.day] + ' 单）' : '') +
        (late ? '，已经过了应出库日期' : (x.day === today ? '，今天' : ''));
      row.append(cell);
    });
    if (r.leftNoDate) row.append(el('span', 'dd', '没有应出库时间 ' + r.leftNoDate + ' 单'));
    if (!r.rows) row.append(el('span', 'muted', c.orders ? '没查到出库单（拣选单上写着 ' + c.orders + ' 单）' : '没有出库单'));
    // 复核任务这一轮还没查全：这里是上次查到的数，实际没复核的可能更少
    if (!r.queried && r.left) row.append(el('span', 'muted', '（复核任务待查，实际可能更少）'));
    if (r.cancelled) row.append(el('span', 'muted', '另有已取消 ' + r.cancelled + ' 单不计'));
    // 拣选失败 / 复核失败的出库单是异常单，另外单独处理，不算未复核（用户 2026-12-08 定的）。鼠标悬停能看到是哪些包裹
    if (r.failed) {
      const fl = el('span', 'muted fl', '另有' + r.failBy.map((x) => x.name + ' ' + x.n + ' 单').join('、') + '不计');
      fl.title = '出库单是拣选失败 / 复核失败的是异常单，另外单独处理，不算未复核、也不算进总单数（包裹号  出库单状态）' +
        (r.failed > r.failList.length ? '，只列前 ' + r.failList.length + ' 个' : '') + '：\n' +
        r.failList.map((x) => x.pkg + '  ' + x.name).join('\n') +
        '\n这些单处理好、不再是失败状态之后，下次刷新会重新按正常单算';
      row.append(fl);
    }
    row.append(relookEl(r.at, tz, c.pickNo));
    return row;
  }

  // 「已复核 X / N 单」那一行加一条进度条。rest：右边那几个字（一个元素），extra：再往右的小链接
  function progressEl(label, n, total, rest, extra) {
    const wrap = document.createDocumentFragment();
    const pg = el('div', 'pg');
    pg.append(el('span', '', label), el('span', 'big', String(n)), el('span', 'of', '/ ' + total + ' 单'));
    if (rest || extra) {
      const r = el('span', 'rest');
      if (rest) r.append(rest);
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

  const leftLine = (x) => (x.cont || '（没有容器号）') + '  ' + x.pkg + '  ' + leftDesc(x);

  // 卡片下半部分：复核进度、还没复核的（复核用时和复核员在 timeEl）
  function reviewEl(c, tz, q, today) {
    const frag = document.createDocumentFragment();
    const r = c.review;
    if (!r) {
      const line = el('div', 'line');
      // 勾了「查复核明细」的，这几个字能点：只查这一张；没勾的不查，就只是说明
      if (state.prefs.showRev) {
        const e = lookupTrouble(c.pickNo);
        line.append(el('span', 'muted', '复核明细 '), askEl(e ? (e.verify ? '没查（WMS 要求滑块验证）' : '没查到（WMS 报错）') : '待查', e, c.pickNo));
      } else {
        line.append(el('span', 'muted', '复核明细没查（上面勾「查复核明细」）'));
      }
      frag.append(line);
      return frag;
    }
    let rest;
    if (!r.queried) {
      // 已复核的数是之前查到并记住的，还没复核完的那些这一轮还没查
      rest = r.left && state.prefs.showRev ? askEl('还有 ' + r.left + ' 单待查', null, c.pickNo) : el('span', '', r.left ? '还有 ' + r.left + ' 单没查' : '');
    } else if (r.left) {
      rest = el('span', 'lf', '还剩 ' + r.left + ' 单');
      rest.title = '还没复核的 ' + r.left + ' 个包裹（容器号  包裹号  现在的情况）' + (r.left > r.leftList.length ? '，只列前 ' + r.leftList.length + ' 个' : '') + '：\n' +
        r.leftList.map(leftLine).join('\n');
    } else {
      rest = el('span', '', '都复核完了');
    }
    frag.append(progressEl('已复核', r.reviewed, r.total, rest, null));

    const hit = (v) => !!q && String(v).toLowerCase().indexOf(q) >= 0;
    // 还没复核的不多时，把它们所在的容器号直接列出来，方便去找
    if (r.queried && r.left > 0 && r.left <= CONFIG.ui.leftTags) {
      const box = el('div', 'left');
      box.append(el('span', 'lab', '还没复核的'));
      r.leftList.forEach((x) => {
        const t = el('span', 'lt' + (doingSt(x.st) ? ' doing' : '') + (hit(x.cont) || hit(x.pkg) ? ' hit' : ''), x.cont || '…' + x.pkg.slice(-8));
        t.title = leftLine(x);
        box.append(t);
      });
      frag.append(box);
    }

    const notes = [];
    // 已取消的单数写在「未复核」那一行末尾；其中反查出库单之后才取消的在这里补一句
    if (r.late) notes.push('其中 ' + r.late + ' 单是反查出库单之后才取消的，已从总数里扣掉');
    if (r.abnormal) notes.push('其中异常完成 ' + r.abnormal + ' 单');
    if (r.doing) notes.push('正在复核 ' + r.doing + ' 单');
    if (r.partial) notes.push('有 ' + r.partial + ' 单复核了一部分件数');
    if (r.noTask) notes.push('有 ' + r.noTask + ' 个包裹还没有复核任务');
    if (r.noPkg) notes.push('有 ' + r.noPkg + ' 张出库单没有包裹号');
    if (!r.rows) notes.push(c.orders ? '没查到出库单（拣选单上写着 ' + c.orders + ' 单）' : '没有出库单');
    else if (r.total + r.failed + r.cancelled + r.noPkg !== c.orders) notes.push('拣选单上写着 ' + c.orders + ' 单，查到 ' + (r.total + r.failed + r.cancelled + r.noPkg) + ' 张出库单');
    if (notes.length) frag.append(el('div', 'foot', notes.join(' · ')));
    return frag;
  }

  // 卡片最下面：复核用时和复核员，都按「出库复核」任务算（用户 2026-12-08 定的，见 reviewTime）：
  // 每个复核员 = 领取了哪几个任务、这些任务一共多少件、用了多久；包裹量 = 这些任务的明细里出库单去重后复核完了几张（见 detailSummary），
  // 要点「查包裹量」查过明细才有。按包裹的复核记录数的单数不再放在这里：那是另一步（包裹复核），和出库复核任务的领取人对不上
  // 「UPH 86」这样的小标签，低于设定值的标红。x：{ uph, low }；what：算的是什么，写在悬停提示里
  function uphEl(x, limit, what) {
    const e = el('span', 'uph' + (x.low ? ' low' : ''), 'UPH ' + Math.round(x.uph));
    e.title = what + '，每小时 ' + Math.round(x.uph) + ' 件' + (x.low ? '，低于设定的 ' + limit : '（设定的下限是 ' + limit + '）');
    return e;
  }

  // fl：这张卡片上的异常（cardFlags 的结果）
  function timeEl(c, tz, q, today, fl) {
    const frag = document.createDocumentFragment();
    const r = c.review;
    const t = c.time;
    if (!r && !t) return frag;
    const hit = (v) => !!q && String(v).toLowerCase().indexOf(q) >= 0;
    const taskLine = (x) => (x.cont || '（没有容器号）') + '  ' + x.op + '  ' + fmtShort(x.s, tz, today) + ' → ' +
      (x.f ? fmtShort(x.f, tz, today) + '  用时 ' + durText(x.dur) : '还没完成，已 ' + durText(x.dur)) + '  ' + x.aq + ' / ' + x.eq + ' 件' +
      (x.orders == null ? '' : '  复核完 ' + x.ordersDone + ' / ' + x.orders + ' 单' + (x.stale ? '（查完之后任务又有变化）' : ''));

    const line = el('div', 'line');
    if (t && t.tasks) {
      line.append(document.createTextNode('复核总人时 '), el('b', '', durText(t.sec)));
      const bits = ['已完成 ' + t.done + ' 个'];
      if (t.doing) bits.push('还在做 ' + t.doing + ' 个');
      if (t.idle) bits.push('没人领取 ' + t.idle + ' 个');
      line.append(el('span', 'muted', '（' + t.tasks + ' 个出库复核任务：' + bits.join('、') + '）'));
      line.title = '系统把这张拣选单分成了 ' + t.tasks + ' 个出库复核任务，一个任务归一个复核员。一个任务的用时 = 完成 − 领取；总人时 = 已完成的任务用时加起来。' +
        (t.doing ? '\n还在做的 ' + t.doing + ' 个任务没有完成时间，没算进去（从领取到现在合计 ' + durText(t.doingSec) + '）。' : '') +
        '\n任务缺一两件货会一直挂着，挂了很久才完成的也照原样算在里面。用时最长的几个（播种墙容器  复核员  领取 → 完成  件数）：\n' +
        t.list.slice(0, 8).map(taskLine).join('\n');
    } else if (t) {
      line.append(el('span', 'muted', '还没有出库复核任务'));
    } else if (state.prefs.showRev) {
      line.append(el('span', 'muted', '复核用时待查（出库复核任务还没查）'));
    }
    if (r && r.last) line.append(el('span', 'muted', (line.childNodes.length ? ' · ' : '') + '最后一个包裹在 ' + durText(r.sinceLast) + '前复核完'));
    if (line.childNodes.length) frag.append(line);

    const list = t ? t.people : [];
    if (!list.length) return frag;
    const rv = el('div', 'rv');
    const lab = el('span', 'lab', '复核员 ' + list.length + ' 人 · 包裹量 · 出库复核任务和件数 · 用时（各任务完成 − 领取，相加）· UPH（满 ' + CONFIG.alert.minMinutes + ' 分钟才算）');
    // 包裹量要查任务明细才有：点一下只查这一张拣选单的。查过的任务记住；件数有变化的任务，之后每次刷新会自动补查
    const missing = t.claimed - t.detTasks + t.stale;
    if (missing > 0) {
      const ask = el('span', 'ask', t.detTasks ? '补查包裹量（还差 ' + missing + ' 个任务）' : '查包裹量');
      ask.style.marginLeft = '8px';
      ask.title = '点一下查这张拣选单每个出库复核任务的明细（一个任务 1 个请求，这次约 ' + (missing + 1) + ' 个），' +
        '数出每个复核员领的任务里复核完了几张出库单（出库单去重）。查过的任务记住，已完成的不再查；之后每次刷新只补查件数有变化的任务。' +
        '正在刷新的时候点了不起作用，等这一轮查完再点';
      ask.addEventListener('click', (ev) => { ev.stopPropagation(); loadDetails(c.pickNo); });
      lab.append(ask);
    }
    rv.append(lab);
    const limit = CONFIG.ui.peopleShown;
    // 搜到了收起来的复核员时，这张卡片自动全部展开
    const hidden = list.slice(limit);
    const open = state.expanded.has(c.pickNo) || hidden.some((x) => hit(x.name));
    (open ? list : list.slice(0, limit)).forEach((p) => {
      const row = el('div', 'rr');
      // 包裹量：他领的任务里复核完了几张出库单。没查明细的空着；只查了一部分任务的后面带省略号
      const qty = el('span', 'rq');
      if (p.detTasks) {
        qty.append(el('b', '', String(p.ordersDone)), document.createTextNode((p.ordersDone < p.orders ? ' / ' + p.orders : '') + ' 单' + (p.detTasks < p.tasks ? '…' : '')));
      }
      const dur = el('span', 'rd');
      if (p.done) dur.append(document.createTextNode(durText(p.sec)));
      if (p.doing) dur.append(el('span', 'muted', (p.done ? ' ＋' : '') + '在做 ' + p.doing + ' 个'));
      const pu = fl ? fl.people.get(p.name) : null;
      row.append(el('span', 'rn', p.name), qty, el('span', 'rt', p.tasks + ' 个任务 · ' + (p.qty === p.eq ? p.qty : p.qty + ' / ' + p.eq) + ' 件'), dur,
        pu ? uphEl(pu, alertCfg().reviewUph, p.name + ' 已完成的 ' + pu.n + ' 个任务用了 ' + durText(pu.sec) + ' 复核 ' + pu.qty + ' 件') : el('span', 'uph', ''));
      row.title = p.name + ' 领了 ' + p.tasks + ' 个出库复核任务，一共 ' + p.eq + ' 件、已复核 ' + p.qty + ' 件' +
        (p.detTasks ? '；查过明细的 ' + p.detTasks + ' 个任务里有 ' + p.orders + ' 张出库单，复核完 ' + p.ordersDone + ' 张' : '；包裹量还没查（点上面的「查包裹量」）') +
        (p.done ? '\n已完成的 ' + p.done + ' 个任务用时相加 ' + durText(p.sec) : '') +
        (p.doing ? '\n还在做 ' + p.doing + ' 个（从领取到现在合计 ' + durText(p.doingSec) + '，没算进去）' : '') +
        '\n' + p.list.map(taskLine).join('\n');
      if (hit(p.name)) row.classList.add('hit');
      rv.append(row);
    });
    if (hidden.length) {
      const more = el('span', 'more', open ? '收起 ▴' : '另外 ' + hidden.length + ' 人 · 共 ' + hidden.reduce((n, x) => n + x.qty, 0) + ' 件 ▾');
      more.addEventListener('click', () => {
        if (state.expanded.has(c.pickNo)) state.expanded.delete(c.pickNo);
        else state.expanded.add(c.pickNo);
        render();
      });
      rv.append(more);
    }
    frag.append(rv);
    return frag;
  }

  function cardEl(c, tz, q, today) {
    const a = alertCfg();
    const fl = cardFlags(c, a);
    const card = el('div', 'pc s-' + c.status + (fl.prod || fl.uph ? ' alert' : ''));

    const ph = el('div', 'ph');
    const no = el('div', 'no');
    const cut = Math.max(0, c.pickNo.length - 5);
    no.append(el('span', 'pre', c.pickNo.slice(0, cut)), document.createTextNode(c.pickNo.slice(cut)));
    no.title = c.pickNo;
    const badge = el('span', 'badge', c.statusText);
    badge.title = 'WMS 里拣选单的状态：' + (PICK_STATUS[c.pickStatus] || c.pickStatus) + '。' + STATUS_BY[c.status].desc;
    ph.append(no);
    // 异常卡片右上角标出异常类型，两种可以同时有
    if (fl.prod) {
      const t = el('span', 'ab t-prod', '生产异常');
      t.title = '停在「' + c.statusText + '」已经 ' + durText(c.waited) + '，超过了设定的 ' + a.blockHours + ' 小时';
      ph.append(t);
    }
    if (fl.uph) {
      const t = el('span', 'ab t-uph', 'UPH 异常');
      t.title = '有复核员每小时复核的件数低于设定的 ' + a.reviewUph + '，卡片上标红的就是';
      ph.append(t);
    }
    ph.append(badge);
    card.append(ph);

    const meta = el('div', 'meta');
    const tot = el('span', 'tot');
    tot.append(document.createTextNode('共 '), el('b', '', String(c.orders)), document.createTextNode(' 单'));
    meta.append(tot);
    if (c.items) meta.append(el('span', '', c.items + ' 件'));
    if (c.sowText) meta.append(el('span', 'tag', c.sowText));
    if (c.pickEnd) {
      const pk = el('span', 'tag', '拣选完成 ' + fmtShort(c.pickEnd, tz, today));
      pk.title = '拣选 ' + fmtTime(c.pickStart, tz) + ' → ' + fmtTime(c.pickEnd, tz) +
        (c.containers.length ? '\n拣选容器 ' + c.containers.length + ' 个：' + c.containers.join('、') : '') +
        (c.pickers.length ? '\n拣选员：' + c.pickers.join('、') : '');
      meta.append(pk);
    }
    card.append(meta);

    const line = el('div', 'line');
    if (c.since) {
      line.append(document.createTextNode((c.status === 'waitreview' ? '还没开始复核 · ' : '') + c.sinceText + ' ' + fmtTime(c.since, tz) + ' · 已 '));
      line.append(el('span', fl.prod ? 'red' : 'wt', durText(c.waited)));
    } else {
      line.append(el('span', 'muted', c.sinceText + '时间未知'));
    }
    card.append(line);
    // 未复核的单各应出库日期多少：勾了「查复核明细」就一直有这一行；没勾但已经有数据也显示
    if (state.prefs.showRev || c.review) card.append(dueEl(c, tz, today));
    card.append(reviewEl(c, tz, q, today));
    card.append(timeEl(c, tz, q, today, fl));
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

  // 第二行的应出库日期标签：全部 / 未查到 / 每个应出库日期。数字是**还没复核**的单数（不是拣选单张数；复核完的、已取消的不计），
  // 可以多选。复核完的单对这个看板来说已经完成了，不数（用户 2026-12-08 定的）；某一天的单都复核完了，这一天的标签就没有了
  function renderDueChips() {
    const b = state.board;
    dueChips.textContent = '';
    if (!b) return;
    const f = state.filter.due;
    const days = new Map(); // 日期 → { picks: 几张拣选单, orders: 还没复核的有多少单 }
    let none = 0; // 归到「未查到」的拣选单张数：还没查过的，或者有单没有应出库时间的
    let noneOrders = 0; // 这些的单数：还没查过的按拣选单上写的单数算，查过的按没复核、又没有应出库时间的单数算
    b.cards.forEach((c) => {
      const r = c.review;
      if (!r) { none++; noneOrders += num(c.orders); return; }
      if (r.leftNoDate) { none++; noneOrders += r.leftNoDate; }
      r.leftDays.forEach((x) => { const v = days.get(x.day) || { picks: 0, orders: 0 }; v.picks++; v.orders += x.n; days.set(x.day, v); });
    });
    let allOrders = noneOrders;
    days.forEach((v) => { allOrders += v.orders; });
    const numEl = (n) => { const s = el('span', 'n', String(n)); const u = el('span', 'u', ' 单'); const w = el('span', ''); w.append(s, u); return w; };
    // 选中的日期刷新后已经没有拣选单了：去掉，免得卡在一个点不到的筛选上
    Array.from(f).forEach((k) => { if (k !== DUE_NONE && !days.has(k)) f.delete(k); });
    const toggle = (k) => { if (f.has(k)) f.delete(k); else f.add(k); render(); };
    const today = dayKey(b.nowSec, b.tz);
    const dueHint = el('span', 'hint', '未复核 · 按应出库日期');
    dueHint.title = '后面每个标签的数是这一天应出库、现在还没复核的单数。已经复核完的不算；拣选失败 / 复核失败的异常单也不算';
    dueChips.append(dueHint);
    const all = el('span', 'chip dc' + (f.size ? '' : ' on'), '全部 ');
    all.append(numEl(allOrders));
    all.title = '不按应出库日期筛选。看板上 ' + b.total + ' 张拣选单，还没复核的共 ' + allOrders + ' 单（= 后面各标签的数加起来；复核完的、已取消的不计；还没查过的拣选单先按整张的单数算）';
    all.addEventListener('click', () => { f.clear(); render(); });
    dueChips.append(all);
    const miss = el('span', 'chip dc' + (f.has(DUE_NONE) ? ' on' : '') + (none ? '' : ' zero'), '未查到 ');
    miss.append(numEl(noneOrders));
    miss.title = '不知道应出库日期的：还没查过的拣选单（按拣选单上写的单数算），或者没复核的单里没有应出库时间的。一共 ' + none + ' 张拣选单、' + noneOrders +
      ' 单。点一下只看这些拣选单，可以多选';
    miss.addEventListener('click', () => toggle(DUE_NONE));
    dueChips.append(miss);
    Array.from(days.keys()).sort().forEach((day) => {
      const v = days.get(day);
      const late = day < today;
      const chip = el('span', 'chip dc' + (late ? ' late' : (day === today ? ' today' : '')) + (f.has(day) ? ' on' : ''), day.slice(5) + ' ');
      chip.append(numEl(v.orders));
      chip.title = day + (late ? '（已经过了应出库日期）' : (day === today ? '（今天）' : '')) + ' 应出库、还没复核的 ' + v.orders + ' 单（复核完的、已取消的不计），在 ' + v.picks +
        ' 张拣选单里。点一下只看还有这一天的单没复核的拣选单，可以多选';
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
    const hidden = [];
    if (b.done.length) hidden.push(b.done.length + ' 张已复核完');
    if (b.old.length) hidden.push(b.old.length + ' 张老单');
    shown.textContent = (list.length === b.total ? '共 ' + b.total + ' 张拣选单 · ' + b.orders + ' 单' : '显示 ' + list.length + ' / ' + b.total + ' 张') +
      (b.known ? ' · 已复核 ' + b.reviewed + ' / ' + b.reviewTotal + ' 单' : '') +
      (hidden.length ? '，另 ' + hidden.join('、') + '未显示' : '');
    shown.title = (b.known ? '「已复核 ' + b.reviewed + ' / ' + b.reviewTotal + ' 单」是查到了复核明细的 ' + b.known + ' 张拣选单合起来的数（已取消的、拣选失败 / 复核失败的不计）\n' : '') +
      (b.done.length ? '每一单都已复核或已取消的拣选单当作复核完成，不显示（WMS 里它们还是「复核中」；拣选失败 / 复核失败的异常单不算未复核）：\n' +
        b.done.map((o) => o.pickNo + '（已复核 ' + o.reviewed + ' 单' + (o.cancelled ? '、已取消 ' + o.cancelled + ' 单' : '') +
          (o.failed ? '、拣选失败 / 复核失败 ' + o.failed + ' 单' : '') +
          (o.last ? '，最后一个 ' + fmtTime(o.last, d.tz) + ' 复核完' : '') + '）').join('\n') + '\n' : '') +
      (b.old.length ? '建了超过 ' + CONFIG.pick.maxAgeDays + ' 天、还停在复核中的拣选单不显示：\n' +
        b.old.map((o) => o.pickNo + '（' + fmtTime(o.created, d.tz) + ' 建，' + o.orders + ' 单）').join('\n') : '');
    if (!list.length) {
      content.append(el('div', 'empty', b.total ? '没有符合筛选条件的拣选单' : '现在没有还在复核的一单多拣选单'));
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
    if (code === 'TOO_MANY') return '请求数超过上限 ' + err.detail + ' 次，已停止。再点「刷新」会接着查没查完的。';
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
  const AUTO_KEY = 'ttpMultiReviewAutoAt';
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

  // 反查到一张拣选单的出库单：记下应出库日期和包裹；它之前记过的复核汇总作废，重新算。
  // lookedAt：这份出库单是什么时候查的（用合流看板查过的结果时是它查的那一刻），不给就是现在
  function setLookup(pickNo, list, tz, lookedAt) {
    const at = num(lookedAt) || Date.now();
    const codes = cancelStatusCodes();
    state.due.set(pickNo, Object.assign(dueSummary(list, tz, codes), { at }));
    // 反查这一刻出库单已经是拣选失败 / 复核失败的，直接记成失败，不进「未复核」
    state.pkg.set(pickNo, pkgInfo(list, codes, at, tz, failStatusCodes()));
    state.agg.delete(pickNo);
    state.live.delete(pickNo);
    state.revAt.delete(pickNo);
  }

  const failStatusCodes = () => new Set((CONFIG.pkg.failStatus || []).map(num).filter(Boolean));

  // 查全仓现在是拣选失败 / 复核失败的出库单（1 个请求），对到记着的每张拣选单上：失败的包裹从「未复核」里拿出来，
  // 已经不是失败的放回去。看板判成复核完、没显示的拣选单也一起对（它剩下的失败单要是处理好了又成了正常单，会重新显示出来）。
  // force：手动点的「刷新」，不管上次是多久之前查的。没查成（报错 / 滑块验证）时沿用上一次的结果，不影响后面的步骤
  async function syncFailed(run, call, progress, stats, force) {
    const codes = failStatusCodes();
    if (!codes.size) return;
    const p = state.pkgPause;
    if (p && Date.now() < p.until) { stats.failSkip = true; return; }
    const every = num(CONFIG.pkg.failEveryMinutes) * 60000;
    if (!force && state.failed && Date.now() - state.failed.at < every) return;
    // 公用账本说现在不能查这个接口（被拦过，大家先停着 / 这一阵查得够多了）：人点的「刷新」也一样不查，沿用上一次的结果
    const room = gate.room();
    if (!room.ok) { stats.failSkip = true; stats.failGate = room; return; }
    progress('拣选失败 / 复核失败的出库单');
    const before = run.calls;
    let res;
    try {
      res = await collectFailed(pkgFetch(call), codes, cancelStatusCodes());
    } catch (err) {
      stats.failCalls += run.calls - before;
      // 登录失效、断网这类照旧整个停下；接口有返回、只是返回的是错误（包括要求滑块验证）时记下来，后面的照常查
      if (!err || err.code !== 'API') throw err;
      state.lastError = { at: Date.now(), step: run.step, path: err.path, code: err.apiCode, text: err.detail, raw: err.raw, picks: [] };
      // 和反查出库单是同一个接口：要求滑块验证时一起停，到点自动再试（见 verifyPause）
      if (err.verify) state.pkgPause = verifyPause(err.detail);
      else stats.failErr = err.detail;
      return;
    }
    stats.failCalls += run.calls - before;
    if (!res.complete) stats.failPartial = res.total;
    let moved = 0;
    state.pkg.forEach((info, no) => {
      const n = applyFailed(info, res.map, !res.complete);
      if (!n) return;
      moved += n;
      const live = state.live.get(no);
      if (live) info.fail.forEach((code, pkg) => live.delete(pkg));
    });
    state.failed = { at: Date.now(), n: res.map.size, rows: res.rows, total: res.total, complete: res.complete };
    if (moved) saveStores();
    rebuild();
    render();
  }

  // 查这几张拣选单还没复核完的包裹的复核任务：不分拣选单凑成 100 个一批，查回来一批记一批。
  // 返回 false = 没查完（到了一次刷新的上限，或者接口报错），这一轮别的拣选单的复核任务也先不查了
  async function queryLeft(pickNos, run, call, win, progress, stats, label) {
    const owner = new Map();
    const need = [];
    pickNos.forEach((no) => {
      const info = state.pkg.get(no);
      if (!info) return;
      info.left.forEach((pkg) => { if (!owner.has(pkg)) { owner.set(pkg, no); need.push(pkg); } });
    });
    const size = Math.max(1, CONFIG.task.pkgBatch);
    const processed = new Set();
    let ok = true;
    for (let i = 0; i < need.length; i += size) {
      if (stats.revCalls >= CONFIG.review.maxCalls) { stats.revLeft += need.length - i; ok = false; break; }
      const chunk = need.slice(i, i + size);
      progress(label + ' ' + (Math.floor(i / size) + 1) + ' / ' + Math.ceil(need.length / size) + ' 批（共 ' + need.length + ' 个包裹）');
      const before = run.calls;
      let res;
      try {
        res = await collectTasks((body) => call(CONFIG.task.apiPath, body), chunk, win, null, CONFIG.task.recheckTypes, '复核任务', size);
      } catch (err) {
        stats.revCalls += run.calls - before;
        // WMS 对这一批报错（接口有返回、只是返回的是错误）时记下来、这一轮不再查复核任务；滑块验证、登录失效、断网这类照旧整个停下
        if (!err || err.code !== 'API' || err.verify) throw err;
        state.lastError = { at: Date.now(), step: run.step, path: err.path, code: err.apiCode, text: err.detail, raw: err.raw, picks: [] };
        stats.revFail = err.detail;
        ok = false;
        break;
      }
      stats.revCalls += run.calls - before;
      stats.revMissing += res.missing;
      foldBatch(state, chunk, res.tasks, owner);
      chunk.forEach((pkg) => processed.add(pkg));
      rebuild();
      render();
    }
    // 这张拣选单还没复核完的包裹这一轮都查到了，才算查全
    pickNos.forEach((no) => {
      const info = state.pkg.get(no);
      if (!info) return;
      let all = true;
      info.left.forEach((pkg) => { if (!processed.has(pkg)) all = false; });
      if (all) state.revAt.set(no, Date.now());
    });
    return ok;
  }

  // 查这几张拣选单的出库复核任务（算复核用时用）：几张拣选单凑一页查，查回来一批更新一批。
  // 返回 false = 没查完（到了一次刷新的上限，或者接口报错）
  async function queryReviewTasks(pickNos, run, call, win, progress, stats) {
    const orders = new Map(state.board.cards.map((c) => [c.pickNo, c.orders]));
    const groups = reviewGroups(pickNos.map((no) => ({ pickNo: no, orders: orders.get(no) || 0 })));
    for (let i = 0; i < groups.length; i++) {
      if (stats.rvtCalls >= CONFIG.reviewTask.maxCalls) { stats.rvtLeft += groups.slice(i).reduce((n, g) => n + g.length, 0); return false; }
      progress('出库复核任务 ' + (i + 1) + ' / ' + groups.length + ' 批');
      const before = run.calls;
      let res;
      try {
        res = await collectTasks((body) => call(CONFIG.task.apiPath, body), groups[i], win, null, CONFIG.task.reviewTypes, '出库复核任务', groups[i].length);
      } catch (err) {
        stats.rvtCalls += run.calls - before;
        if (!err || err.code !== 'API' || err.verify) throw err;
        state.lastError = { at: Date.now(), step: run.step, path: err.path, code: err.apiCode, text: err.detail, raw: err.raw, picks: groups[i] };
        stats.rvtFail = err.detail;
        return false;
      }
      stats.rvtCalls += run.calls - before;
      stats.rvtMissing += res.missing;
      const by = new Map(groups[i].map((no) => [no, []]));
      res.tasks.forEach((t) => { const x = liteRv(t); if (by.has(x.pick)) by.get(x.pick).push(x); });
      const at = Date.now();
      by.forEach((list, no) => state.rvt.set(no, { at, tasks: list }));
      rebuild();
      render();
    }
    return true;
  }

  // 查这几张拣选单的出库复核任务的明细（数包裹量用）：只查有人领取、还没查过或者查完之后又有变化的任务，一个任务一个请求。
  // 返回 false = 没查完（到了上限，或者接口报错）
  async function queryDetails(pickNos, run, call, progress, stats, maxCalls) {
    const todo = [];
    pickNos.forEach((no) => {
      const rec = state.rvt.get(no);
      if (!rec) return;
      rec.tasks.forEach((t) => {
        if (!t.no || !t.s || cancelSt(t.st)) return;
        const d = state.det.get(t.no);
        if (d && d.sig === taskSig(t)) return;
        todo.push({ pick: no, t });
      });
    });
    let ok = true;
    for (let i = 0; i < todo.length; i++) {
      if (stats.detCalls >= maxCalls) { stats.detLeft += todo.length - i; ok = false; break; }
      const x = todo[i];
      progress('任务明细 ' + (i + 1) + ' / ' + todo.length + ' 个任务');
      let res;
      try {
        res = await collectDetail((body) => call(CONFIG.detail.apiPath, body), x.t.no);
      } catch (err) {
        stats.detCalls++;
        if (!err || err.code !== 'API' || err.verify) { saveDetStore(); throw err; }
        state.lastError = { at: Date.now(), step: run.step, path: err.path, code: err.apiCode, text: err.detail, raw: err.raw, picks: [x.pick] };
        stats.detFail = err.detail;
        ok = false;
        break;
      }
      stats.detCalls += res.calls;
      stats.detDone++;
      const sm = detailSummary(res.rows);
      state.det.set(x.t.no, { pick: x.pick, sig: taskSig(x.t), orders: sm.orders, done: sm.done, lines: sm.lines, at: Date.now() });
      if (i % 5 === 4) { rebuild(); render(); }
    }
    if (todo.length) saveDetStore();
    rebuild();
    render();
    return ok;
  }

  // 一次刷新：先出卡片，再补复核明细（查到一张更新一张）。manual：是人点的「刷新」（拣选失败 / 复核失败的出库单每次都查）
  async function start(manual) {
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
      // WMS 不再带回来的拣选单（那边已经是复核完成）和老单，记着的东西都清掉。
      // 看板自己判成复核完、不显示的那些要留着：留着才知道它们复核完了，不会每次刷新都重查一遍
      const onBoard = new Set(state.board.cards.map((c) => c.pickNo).concat(state.board.done.map((x) => x.pickNo)));
      [state.due, state.pkg, state.agg, state.live, state.revAt, state.pkgErr].forEach((m) => Array.from(m.keys()).forEach((no) => { if (!onBoard.has(no)) m.delete(no); }));
      Array.from(state.expanded).forEach((no) => { if (!onBoard.has(no)) state.expanded.delete(no); });
      // 出库复核任务只给还显示着的拣选单记
      const showing = new Set(state.board.cards.map((c) => c.pickNo));
      Array.from(state.rvt.keys()).forEach((no) => { if (!showing.has(no)) state.rvt.delete(no); });
      // 任务明细也一样：拣选单不显示了，它的任务明细就不用记了
      let detDropped = false;
      Array.from(state.det.keys()).forEach((no) => { if (!showing.has(state.det.get(no).pick)) { state.det.delete(no); detDropped = true; } });
      if (detDropped) saveDetStore();
      rebuild();
      render();
      loaded = true;

      const errTtl = CONFIG.errorRetryMinutes * 60000;
      const erredLately = (no) => { const e = state.pkgErr.get(no); return !!e && Date.now() - e.at < errTtl; };
      const paused = () => { const p = state.pkgPause; if (p && Date.now() >= p.until) state.pkgPause = null; return state.pkgPause; };
      const stats = { pkgCalls: 0, pkgDone: 0, pkgLeft: 0, pkgPartial: 0, pkgLent: 0, revCalls: 0, revLeft: 0, revMissing: 0, revFail: '', rvtCalls: 0, rvtLeft: 0, rvtMissing: 0, rvtFail: '', detCalls: 0, detDone: 0, detLeft: 0, detFail: '',
        failCalls: 0, failErr: '', failPartial: 0, failSkip: false, failGate: null };
      const pkgFail = { picks: [], text: '', streak: 0, skipped: 0, verify: false };
      // 公用账本不让再查交易发货单接口时：② 里还剩几张拣选单没反查、是哪种原因（hold / budget）、到几点
      let gateStop = null;

      if (state.prefs.showRev) {
        const win = taskWindow(data.tz, data.asOf);
        const emptyTtl = CONFIG.pkg.emptyRecheckMinutes * 60000;
        const hasInfo = (no) => { const i = state.pkg.get(no); return !!i && i.rows > 0; };
        const needLookup = (no) => { const i = state.pkg.get(no); return !i || (i.rows === 0 && Date.now() - i.at >= emptyTtl); };
        // 还没有出库单的拣选单，先看合流看板是不是查过：查过、出库单也挂全了的直接用它的，不发请求（所以不记账，账本停着的时候也照用）。
        // 放在最前面：⓪ 会把现在是拣选失败 / 复核失败的对上去，① 接着查它们的复核任务，和自己反查到的一样
        state.board.cards.forEach((c) => {
          if (hasInfo(c.pickNo)) return;
          const got = borrowOrders(c.pickNo, c.orders);
          if (!got) return;
          setLookup(c.pickNo, got.list, data.tz, got.at);
          state.pkgErr.delete(c.pickNo);
          stats.pkgLent++;
        });
        if (stats.pkgLent) { saveStores(); rebuild(); render(); }
        // ⓪ 拣选失败 / 复核失败的出库单：全仓一起查（1 个请求），失败的不算未复核。放在最前面，后面就不用再为它们查复核任务了
        await syncFailed(run, call, progress, stats, manual === true);
        // ① 之前反查过出库单的拣选单：只查它们还没复核完的包裹，不分拣选单凑成 100 个一批
        const have = state.board.cards.filter((c) => hasInfo(c.pickNo)).map((c) => c.pickNo);
        let revOk = true;
        if (have.length) revOk = await queryLeft(have, run, call, win, progress, stats, '复核任务');

        // ② 还没反查过出库单的拣选单：一张一张来，先反查出库单（应出库日期 + 包裹号，1～2 个请求），紧接着查它的复核任务
        if (!paused()) {
          const want = state.board.cards.filter((c) => needLookup(c.pickNo) && !erredLately(c.pickNo));
          for (let i = 0; i < want.length; i++) {
            const c = want[i];
            // 每查一张之前先看公用账本：被拦过大家先停着，或者这一阵查得够多了，就停下，剩下的留到以后的刷新
            const room = gate.room();
            if (!room.ok) { gateStop = { why: room.why, until: room.until, left: want.length - i }; break; }
            const need = Math.max(1, Math.ceil(c.orders / CONFIG.pkg.pageSize));
            if (stats.pkgCalls + need > CONFIG.pkg.maxCalls) { stats.pkgLeft = want.length - i; break; }
            progress('出库单 ' + (i + 1) + ' / ' + want.length + ' 张拣选单');
            let res;
            try {
              res = await collectOrders(pkgFetch(call), c.pickNo);
            } catch (err) {
              // WMS 对这一张报错（接口有返回、只是返回的是错误）时记下来接着查别的；登录失效、断网这类照旧整个停下
              if (!err || err.code !== 'API') throw err;
              state.lastError = { at: Date.now(), step: run.step, path: err.path, code: err.apiCode, text: err.detail, raw: err.raw, picks: [c.pickNo] };
              state.pkgErr.set(c.pickNo, { at: Date.now(), text: err.detail });
              stats.pkgCalls++;
              pkgFail.picks.push(c.pickNo);
              pkgFail.text = err.detail;
              const rest = want.length - i - 1;
              // 要求滑块验证：这一项先停（所有看板、所有标签页一起，见 verifyPause），到点自动再试；人把勾去掉再勾上就马上解除
              if (err.verify) { pkgFail.verify = true; pkgFail.skipped = rest; state.pkgPause = verifyPause(err.detail); rebuild(); render(); break; }
              rebuild();
              render();
              if (++pkgFail.streak >= CONFIG.failStreak) { pkgFail.skipped = rest; state.pkgPause = { until: Date.now() + CONFIG.pauseMinutes * 60000, text: err.detail }; break; }
              continue;
            }
            pkgFail.streak = 0;
            state.pkgErr.delete(c.pickNo);
            stats.pkgCalls += res.calls;
            if (!res.complete) stats.pkgPartial++;
            setLookup(c.pickNo, res.list, data.tz);
            stats.pkgDone++;
            saveStores();
            rebuild();
            render();
            if (revOk) {
              revOk = await queryLeft([c.pickNo], run, call, win, progress, stats, '复核任务（第 ' + (i + 1) + ' / ' + want.length + ' 张拣选单）');
              saveStores();
            } else {
              stats.revLeft += state.pkg.get(c.pickNo).left.size;
            }
          }
        }
        rebuild();
        render();
        // ③ 出库复核任务：看板上还显示着的每张拣选单都查（已经判成复核完、不显示的不查），用来算每个复核员的用时和总人时
        const showingNow = state.board.cards.map((c) => c.pickNo);
        if (showingNow.length) await queryReviewTasks(showingNow, run, call, win, progress, stats);
        rebuild();
        render();
        // ④ 任务明细（包裹量）：只给点过「查包裹量」的拣选单补查——它们的任务里新领取的、件数有变化的
        const opted = new Set();
        state.det.forEach((d) => opted.add(d.pick));
        const optedNow = showingNow.filter((no) => opted.has(no));
        if (optedNow.length) await queryDetails(optedNow, run, call, progress, stats, CONFIG.detail.maxCalls);
      }

      const b = state.board;
      const extra = [];
      if (stats.failCalls) extra.push(stats.failCalls + ' 个查拣选失败 / 复核失败的出库单');
      if (stats.pkgCalls) extra.push(stats.pkgCalls + ' 个反查 ' + (stats.pkgDone + pkgFail.picks.length) + ' 张拣选单的出库单');
      if (stats.revCalls) extra.push(stats.revCalls + ' 个按包裹查复核记录');
      if (stats.rvtCalls) extra.push(stats.rvtCalls + ' 个查出库复核任务');
      if (stats.detCalls) extra.push(stats.detCalls + ' 个补查任务明细');
      let msg = '刷新完成（' + fmtClock(data.asOf, data.tz) + '）：复核中的一单多拣选单 ' + b.total + ' 张、共 ' + b.orders + ' 单（待复核 ' + b.counts.waitreview + ' 张、复核中 ' +
        b.counts.reviewing + ' 张）' + (b.known ? '，查到复核明细的 ' + b.known + ' 张里已复核 ' + b.reviewed + ' / ' + b.reviewTotal + ' 单' : '') +
        '，发了 ' + run.calls + ' 个 WMS 请求' + (extra.length ? '（其中 ' + extra.join('、') + '）' : '') + '。';
      if (stats.pkgLent) msg += '有 ' + stats.pkgLent + ' 张拣选单的出库单用的是合流看板查过的，没有再查。';
      // 拣选失败 / 复核失败的异常单：显示着的卡片上的 + 判成复核完没显示的那些拣选单里的
      const failShown = b.cards.reduce((n, c) => n + (c.review ? c.review.failed : 0), 0);
      const failHidden = b.done.reduce((n, x) => n + num(x.failed), 0);
      if (failShown + failHidden) {
        msg += '拣选失败 / 复核失败的异常单 ' + (failShown + failHidden) + ' 单没算进未复核' +
          (failHidden ? '（其中 ' + failHidden + ' 单在没显示的拣选单里）' : '') + '。';
      }
      if (b.done.length) msg += '另有 ' + b.done.length + ' 张每一单都已复核或已取消（WMS 里还是「复核中」），当作复核完成没有显示。';
      if (b.old.length) msg += '另有 ' + b.old.length + ' 张建了超过 ' + CONFIG.pick.maxAgeDays + ' 天的老单没有显示。';
      const notes = [];
      if (stats.failErr) notes.push('拣选失败 / 复核失败的出库单这次没查到（WMS 返回错误：' + stats.failErr + '），沿用上一次查到的；没查到过的话，这两种单会先算在未复核里');
      if (stats.failPartial) notes.push('拣选失败 / 复核失败的出库单有 ' + stats.failPartial + ' 张，只拉了前 ' + (CONFIG.pkg.failMaxPages * CONFIG.pkg.pageSize) + ' 张，个别失败单可能还算在未复核里');
      if (pkgFail.picks.length && !pkgFail.verify) {
        notes.push('有 ' + pkgFail.picks.length + ' 张拣选单的出库单没查到（应出库日期 / 复核明细出不来），WMS 返回错误：' + pkgFail.text + '（' + pkgFail.picks.slice(0, 3).join('、') + (pkgFail.picks.length > 3 ? ' 等' : '') + '）' +
          (pkgFail.streak >= CONFIG.failStreak ? '，连着 ' + CONFIG.failStreak + ' 张都报错' + (pkgFail.skipped > 0 ? '，剩下 ' + pkgFail.skipped + ' 张这次没再查' : '') :
            '，其余的照常查了；' + CONFIG.errorRetryMinutes + ' 分钟后再刷新会重查'));
      }
      const p = state.pkgPause;
      if (p && state.prefs.showRev) {
        if (p.verify) {
          notes.push(verifyText(p.text) + (pkgFail.skipped > 0 ? '（这次还有 ' + pkgFail.skipped + ' 张没查）' : '') + '；已经查过的卡片不受影响' +
            (failStatusCodes().size ? '（拣选失败 / 复核失败的出库单也是查这个接口，这期间沿用上一次查到的）' : ''));
        }
        else {
          notes.push('反查出库单的接口现在不通（WMS 返回错误：' + p.text + '），先停查到 ' + fmtClock(Math.floor(p.until / 1000), data.tz).slice(0, 5) +
            '，这期间刷新不再查它；想马上重试，把上面「查复核明细」的勾去掉再勾上，然后点刷新');
        }
      }
      // 公用账本拦下来的：② 里还剩几张没反查；一张都不剩、只是 ⓪ 那一步没查的，也说一声
      const gs = gateStop || (stats.failGate ? { why: stats.failGate.why, until: stats.failGate.until, left: 0 } : null);
      if (gs) {
        const at = clockAt(gs.until);
        if (gs.why === 'hold') {
          notes.push('交易发货单这个接口之前被 WMS 要求过滑块验证，所有看板先停查到 ' + at + '，到点自动再试' +
            (gs.left > 0 ? '（还有 ' + gs.left + ' 张拣选单没查）' : '（这期间拣选失败 / 复核失败的出库单沿用上一次查到的）') +
            '；做完验证想马上查，把上面「查复核明细」的勾去掉再勾上，再点刷新');
        } else if (gs.left > 0) {
          notes.push('这一阵出库单查得够多了，还有 ' + gs.left + ' 张拣选单留到 ' + at + ' 以后再查（查太快 WMS 会要求滑块验证）；急着看哪一张，点它卡片上的「待查」');
        } else {
          notes.push('这一阵出库单查得够多了，拣选失败 / 复核失败的出库单这次没查，沿用上一次查到的，' + at + ' 以后再查');
        }
      }
      if (stats.pkgLeft > 0) notes.push('还有 ' + stats.pkgLeft + ' 张拣选单的出库单没查（一次最多 ' + CONFIG.pkg.maxCalls + ' 个请求），下次刷新接着查');
      if (stats.pkgPartial > 0) notes.push('有 ' + stats.pkgPartial + ' 张拣选单的出库单没拉全，单数可能偏少');
      if (stats.revFail) notes.push('复核任务没查全，WMS 返回错误：' + stats.revFail + '；卡片上是已经查到的部分');
      if (stats.revLeft > 0 && !stats.revFail) notes.push('还有 ' + stats.revLeft + ' 个包裹的复核任务没查（一次最多 ' + CONFIG.review.maxCalls + ' 个请求），下次刷新接着查，也可以点卡片上的「待查」只查那一张');
      if (stats.revMissing > 0) notes.push('复核任务可能漏了 ' + stats.revMissing + ' 条，个别卡片的已复核数可能偏少');
      if (stats.rvtFail) notes.push('出库复核任务没查全（复核用时出不来），WMS 返回错误：' + stats.rvtFail);
      if (stats.rvtLeft > 0 && !stats.rvtFail) notes.push('还有 ' + stats.rvtLeft + ' 张拣选单的出库复核任务没查（一次最多 ' + CONFIG.reviewTask.maxCalls + ' 个请求），下次刷新接着查');
      if (stats.rvtMissing > 0) notes.push('出库复核任务可能漏了 ' + stats.rvtMissing + ' 条，个别卡片的复核用时可能偏少');
      if (stats.detFail) notes.push('任务明细没查全（个别复核员的包裹量是旧的），WMS 返回错误：' + stats.detFail);
      if (stats.detLeft > 0 && !stats.detFail) notes.push('还有 ' + stats.detLeft + ' 个任务的明细没补查（一次刷新最多 ' + CONFIG.detail.maxCalls + ' 个请求），下次刷新接着查');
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
        (loaded ? '\n卡片已经是这一次的结果，只是复核明细没查完，再点「刷新」会接着查。' : (state.board ? '\n下面仍是上一次的结果。' : '')));
      watch.last = { at: Date.now(), kind: cancelled ? 'stop' : 'err', calls: run.calls, text: errorText(err), verify: !!(err && err.verify),
        login: !!err && (err.code === 'HTTP' || err.code === 'PARSE') };
    } finally {
      saveStores(); // 中途出错也把已经查到的记下来，下次不用重查
      state.run = null;
      setRunning(false);
      state.autoOwn = Date.now(); // 下一次自动刷新从这一次刷完算起（没刷成、被停掉的也算试过一次）
      scheduleAuto();
      if (state.board) { rebuild(); render(); }
    }
  }

  // 只查一张拣选单，不整个刷新：卡片上点「待查」（还没轮到 / 之前没查到）或「重查」（查过了想从头更新）都走这里。
  // 没反查过出库单的先反查（应出库日期 + 包裹号），再查它还没复核完的包裹的复核任务。
  // fresh = 重查：出库单重新反查，已经记住的复核汇总也丢掉重算。没查成时卡片上原来的数不动
  async function lookupOne(pickNo, fresh) {
    if (state.run || !state.data || !state.board) return; // 正在刷新时不插队
    const card = state.board.cards.find((c) => c.pickNo === pickNo);
    if (!card) return;
    const info0 = state.pkg.get(pickNo);
    const refetch = fresh || !info0 || !(info0.rows > 0);
    const run = { cancelled: false, calls: 0, step: (fresh ? '重查 ' : '查 ') + pickNo + (refetch ? ' 的出库单' : ' 的复核任务') };
    state.run = run;
    setRunning(true);
    if (state.autoTimer) { clearTimeout(state.autoTimer); state.autoTimer = null; state.nextAuto = 0; }
    const progress = (text) => { run.step = text; setStatus('loading', '查询中：' + text + '（已发 ' + run.calls + ' 个请求）'); };
    progress(run.step);
    try {
      const call = caller(run);
      let complete = true;
      if (refetch) {
        // 人点的：不看公用账本还让不让查，照查，查了照样记账；查成了账本里的停查也跟着解除
        const res = await collectOrders(pkgFetch(call, true), pickNo);
        complete = res.complete;
        setLookup(pickNo, res.list, state.data.tz);
        state.pkgErr.delete(pickNo);
        // 这个接口能查了：之前因为滑块验证 / 连着报错停下的，顺便解除
        state.pkgPause = null;
        saveStores();
        rebuild();
        render();
      }
      const stats = { revCalls: 0, revLeft: 0, revMissing: 0, revFail: '', rvtCalls: 0, rvtLeft: 0, rvtMissing: 0, rvtFail: '' };
      if (state.prefs.showRev) {
        const win = taskWindow(state.data.tz, Math.floor(Date.now() / 1000));
        await queryLeft([pickNo], run, call, win, progress, stats, pickNo + ' 的复核任务');
        rebuild();
        // 还显示着的话，把它的出库复核任务（复核用时）也重查一遍
        if (state.board.cards.some((c) => c.pickNo === pickNo)) await queryReviewTasks([pickNo], run, call, win, progress, stats);
      }
      rebuild();
      const finished = state.board.done.some((x) => x.pickNo === pickNo);
      setStatus(stats.revFail || stats.rvtFail ? 'warn' : 'ok', '已' + (fresh ? '重查 ' : '查 ') + pickNo + '（只查了这一张，发了 ' + run.calls + ' 个 WMS 请求）' +
        (complete ? '' : '，出库单没拉全，单数可能偏少') + (stats.revFail ? '，复核任务没查全，WMS 返回错误：' + stats.revFail : '') +
        (stats.rvtFail ? '，出库复核任务没查到，WMS 返回错误：' + stats.rvtFail : '') +
        (stats.revMissing > 0 ? '，复核任务可能漏了 ' + stats.revMissing + ' 条' : '') +
        (finished ? '。这一张每一单都已复核或已取消（拣选失败 / 复核失败的异常单不算），当作复核完成，不再显示' : '') + '。其他卡片没动，要更新点「刷新」。');
    } catch (err) {
      const cancelled = err && err.code === 'CANCELLED';
      if (err && err.code === 'API') {
        state.lastError = { at: Date.now(), step: run.step, path: err.path, code: err.apiCode, text: err.detail, raw: err.raw, picks: [pickNo] };
        if (err.verify) state.pkgPause = verifyPause(err.detail);
        else state.pkgErr.set(pickNo, { at: Date.now(), text: err.detail });
      }
      setStatus(cancelled ? 'idle' : 'err', err && err.verify ? verifyText(err.detail) + '。' :
        errorText(err) + (cancelled ? '' : '\n出错的那一步：' + run.step + '。这张卡片上原来的数没动。'));
    } finally {
      saveStores();
      state.run = null;
      setRunning(false);
      scheduleAuto();
      if (state.board) { rebuild(); render(); }
    }
  }

  // 卡片上点「查包裹量」：只查这一张拣选单。先把它的出库复核任务重查一遍（1 个请求，拿到最新的任务和件数），
  // 再一个任务一个请求查明细，数出每个任务里复核完了几张出库单。查过的记住；没查成的不影响已经查到的
  async function loadDetails(pickNo) {
    if (state.run || !state.data || !state.board) return; // 正在刷新时不插队
    if (!state.board.cards.some((c) => c.pickNo === pickNo)) return;
    const run = { cancelled: false, calls: 0, step: '查 ' + pickNo + ' 的包裹量' };
    state.run = run;
    setRunning(true);
    if (state.autoTimer) { clearTimeout(state.autoTimer); state.autoTimer = null; state.nextAuto = 0; }
    const progress = (text) => { run.step = text; setStatus('loading', '查询中：' + pickNo + ' ' + text + '（已发 ' + run.calls + ' 个请求）'); };
    progress('的出库复核任务');
    try {
      const call = caller(run);
      const stats = { rvtCalls: 0, rvtLeft: 0, rvtMissing: 0, rvtFail: '', detCalls: 0, detDone: 0, detLeft: 0, detFail: '' };
      await queryReviewTasks([pickNo], run, call, taskWindow(state.data.tz, Math.floor(Date.now() / 1000)), progress, stats);
      if (stats.rvtFail) throw Object.assign(fail('API', stats.rvtFail), { soft: true });
      await queryDetails([pickNo], run, call, progress, stats, CONFIG.detail.clickMaxCalls);
      const c = state.board.cards.find((x) => x.pickNo === pickNo);
      const t = c && c.time;
      setStatus(stats.detFail || stats.detLeft ? 'warn' : 'ok', '已查 ' + pickNo + ' 的包裹量（只查了这一张，发了 ' + run.calls + ' 个 WMS 请求，其中 ' + stats.detCalls + ' 个查任务明细）' +
        (t ? '：有人领取的 ' + t.claimed + ' 个任务里查了 ' + t.detTasks + ' 个，共 ' + t.orders + ' 张出库单、复核完 ' + t.ordersDone + ' 张' : '') +
        (stats.detFail ? '。没查全，WMS 返回错误：' + stats.detFail : '') +
        (stats.detLeft ? '。还有 ' + stats.detLeft + ' 个任务没查（一次最多 ' + CONFIG.detail.clickMaxCalls + ' 个请求），再点一次接着查' : '') + '。');
    } catch (err) {
      const cancelled = err && err.code === 'CANCELLED';
      if (err && err.code === 'API' && !err.soft) state.lastError = { at: Date.now(), step: run.step, path: err.path, code: err.apiCode, text: err.detail, raw: err.raw, picks: [pickNo] };
      if (err && err.verify) state.autoHold = true;
      setStatus(cancelled ? 'idle' : 'err', errorText(err) + (cancelled ? '已经查到的任务记住了，再点「查包裹量」接着查。' : '\n出错的那一步：' + run.step + '。已经查到的任务记住了。'));
    } finally {
      saveDetStore();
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
    if (!state.board && !state.run) start(true);
    else { scheduleAuto(); if (state.board && !state.run) render(); }
  }

  function close() {
    ov.classList.remove('on');
    scheduleAuto();
  }

  tab.addEventListener('click', open);
  closeBtn.addEventListener('click', close);
  runBtn.addEventListener('click', () => { state.autoHold = false; start(true); });
  stopBtn.addEventListener('click', () => { if (state.run) { state.run.cancelled = true; setStatus('loading', '正在停止…'); } });
  autoSel.addEventListener('change', () => { state.prefs.auto = num(autoSel.value); savePrefs(); scheduleAuto(); if (state.board) render(); });
  // 页面从后台回到前台：定时器可能被浏览器压慢过、电脑可能睡过一觉，重新对一下表，过了点的马上刷
  document.addEventListener('visibilitychange', () => { if (!document.hidden && !state.run) { scheduleAuto(); if (state.board && ov.classList.contains('on')) render(); } });
  qInput.addEventListener('input', () => { state.filter.q = qInput.value; render(); });
  // 重新勾一次：把因为滑块验证 / 连着报错停下的解除，报过错的也重新查；公用账本里记着的「大家先停到几点」也一起解除
  revBox.addEventListener('change', () => { state.prefs.showRev = revBox.checked; state.pkgPause = null; state.pkgErr.clear(); if (revBox.checked) gate.clear(); savePrefs(); if (state.board) render(); });
  setRunning(false);

  // 不发请求，每分钟按当前时间重算一次「已经多久了」
  setInterval(() => {
    if (ov.classList.contains('on') && state.data && !state.run) { rebuild(); render(); }
  }, 60000);

  // 主要给调试和模拟页用
  PAGE.__ttpMultiReview = {
    version: VERSION,
    open, close, refresh: start, lookupOne, loadDetails,
    getBoard: () => state.board,
    getFailed: () => state.failed, // 最近一次查拣选失败 / 复核失败的出库单：什么时候查的、名单里几个包裹、拉全了没有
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
  boardReg.members.multi = {
    id: 'multi', name: '一单多复核看板',
    info: () => {
      // 现在有没有哪一步被 WMS 要求滑块验证：拣选单 / 任务列表（整个刷新停了），或反查出库单那一项
      const p = state.pkgPause;
      const verify = state.autoHold ? ((watch.last && watch.last.verify && watch.last.text) || 'WMS 要求做滑块验证')
        : (p && p.verify && Date.now() < p.until ? '反查出库单（复核明细）被 WMS 要求做滑块验证（' + p.text + '）' : '');
      // lookup：反查出库单查到哪儿了。left = 显示着的卡片里还没有出库单的张数（没反查过、反查下来一张都没有的都算）；
      // hold = 公用账本里所有看板一起停到的那个时间（毫秒），没在停就是 0
      const hold = gate.read().hold;
      const left = state.board ? state.board.cards.filter((c) => { const i = state.pkg.get(c.pickNo); return !i || !(i.rows > 0); }).length : 0;
      return { open: ov.classList.contains('on'), running: !!state.run, dataAt: state.data ? state.data.asOf * 1000 : 0, tz: state.data ? state.data.tz : '', wh: state.data ? state.data.warehouse || '' : '', verify, last: watch.last,
        lookup: { left, hold: hold > Date.now() ? hold : 0 } };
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
