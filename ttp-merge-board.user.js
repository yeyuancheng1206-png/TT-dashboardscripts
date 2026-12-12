// ==UserScript==
// @name         TTP WMS 合流看板
// @namespace    yqn.ttp.mergeboard
// @version      0.3.11
// @description  在 TikTok WMS 页面内看还没取消、还没进复核的普通拣选单现在走到哪一步：待拣选（WMS 里的已创建 / 待拣选 / 已分配，卡片上标出是哪一种）、拣选中、已拣选、合流中、合流完成、待播种、播种中；一张拣选单一张卡片，带拣选容器（拣选员、已拣 / 应拣件数、拣选用时）、合流库位和各应出库日期的出库单数
// @homepageURL  https://github.com/yeyuancheng1206-png/TT-dashboardscripts
// @updateURL    https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-merge-board.user.js
// @downloadURL  https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-merge-board.user.js
// @match        https://wms-ttp.tiktokw.us/*
// @match        http://10.32.105.230/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        unsafeWindow
// @connect      10.32.105.230
// @sandbox      raw
// @noframes
// ==/UserScript==

(function () {
  'use strict';
  const IN_PAGE = typeof window !== 'undefined' && typeof document !== 'undefined';
  // 为了能跨域查 RCS，脚本申请了油猴的权限；这种情况下脚本里的 window 可能是油猴包过一层的，
  // 页面真正的 window 是 unsafeWindow。WMS 的签名组件挂在页面自己的 XMLHttpRequest 上，取数必须用 PAGE 上的那个
  const PAGE = IN_PAGE ? ((typeof unsafeWindow !== 'undefined' && unsafeWindow) || window) : null;
  if (IN_PAGE && PAGE.__ttpMergeBoard) return;
  // 油猴提供的几个函数。不是通过油猴运行时（直接注入页面）它们不存在，这时查不了 RCS，其余功能照常
  const gm = {
    xhr: typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : null,
    get: typeof GM_getValue === 'function' ? GM_getValue : null,
    set: typeof GM_setValue === 'function' ? GM_setValue : null,
    del: typeof GM_deleteValue === 'function' ? GM_deleteValue : null,
  };

  const CONFIG = {
    rcs: {
      // 机器人播种系统（天工 RCS）。它的「集合单号」就是 WMS 的拣选单号
      host: '10.32.105.230',
      origin: 'http://10.32.105.230',
      apiPath: '/rcs/api/v2/orchestrator/collectiveOrder/collectiveOrders_page',
      pageSize: 100,
      maxPages: 5,
      sowingStates: [20], // 20 = 执行中，算「播种中」
      timeoutMs: 15000,
      tokenKey: 'rcsToken',
    },
    pick: {
      apiPath: '/api/v1/supply_chain_wms/pc/outbound/list_pick_order_request',
      // 看板上有哪些拣选单：普通拣选单里 已拣选(302)、拣选中(301)，加上还没开始拣的 已分配(350)、待拣选(303)、已创建(300)（用户 2026-12-07 要的）。
      // 拣选取消(600) 不拉；进了复核的（651 / 652 / 658 / 701 / 702）也不拉
      filter: { pick_order_status: [302, 301, 350, 303, 300], pick_order_op_type: 60, pick_order_type_list: [1], zone_pick_moding_list: [1] },
      pageSize: 50,
      maxPages: 20,
    },
    task: {
      apiPath: '/api/v1/supply_chain_wms/pc/base/task/list_task_batch',
      types: ['outbound_merge', 'sorting'], // 合流和播种两类任务，决定卡片状态
      // 拣选任务：一个容器一条，带拣选员、已拣 / 应拣件数和领取、开始拣选、完成时间。单独查一次，查不到不影响卡片，只是容器上没有件数和用时
      pickTypes: ['pick'],
      batchSize: 50, // 一次查多少张拣选单的任务
      pageSize: 100, // 这个接口每页最多 100，传更大只回 10 条
      lookbackDays: 7, // 任务创建时间：7 天前 0 点 ~ 今天 23:59:59，与任务中心页面默认一致
      maxRepairCalls: 12, // 每批补漏最多再查几次
    },
    mergeLoc: {
      // 任务详情页的「任务明细」接口，一次只能查一个任务批次号；RB 合流库位只有这里有。
      // 同一张拣选单的容器都放在同一个合流库位，所以一张拣选单只查一个容器，查到后记住不再查
      apiPath: '/api/v1/supply_chain_wms/pc/base/task/list_task',
      maxCalls: 40, // 一次刷新最多查多少张拣选单的合流库位
    },
    due: {
      // 交易发货单列表：按拣选单号反查名下的出库单，数各应出库日期（最晚出库时间在仓库时区的日历日）有多少张，已取消的不数
      apiPath: '/api/v1/supply_chain_wms/pc/outbound/list_consignment_outbound_order',
      pageSize: 500, // 这个接口每页最多 500
      maxPages: 20, // 接口只能翻到第 1 万条
      // 一个请求查几张拣选单。只能是 1：把两个单号用逗号拼起来查，真 WMS 返回 0 条（2026-12-03 实测），这个接口一次只认一个拣选单号
      batchPicks: 1,
      maxCalls: 150, // 一次刷新最多为它发多少个请求，没查完的下次刷新接着查
      // 查到出库单的拣选单记住不再查（记在油猴存储里，刷新页面、隔天再开也不重查）：名下的出库单和应出库时间不会变，
      // 只是之后新取消的出库单不会从数里扣掉——想更新某一张，点卡片上「应出库」那一行末尾的「重查」。
      // 2026-12-07 之前是每 30 分钟重查一次，这个接口的自动请求太多，WMS 开始要求滑块验证（见下面的 verifyCodes）
      //
      // 反查下来一张出库单都没有的拣选单（实测是拣完几十到几百天的老单）不在看板上显示。
      // 这些单记在油猴存储里，下次打开看板直接不显示，隔 emptyRecheckHours 小时才重查一次
      hideEmpty: true,
      emptyRecheckHours: 24,
      // 刚建不到一天、还没开始拣的单反查为空，可能只是出库单还没挂上：隔这么久重查一次
      freshEmptyRecheckMinutes: 60,
      // 「已取消」的出库单状态编码：600（2026-12-03 从 WMS 页面的字典里读到的）。
      // 除了这里列的，还会看出库单的 is_cancel 字段，和页面字典里名字带「取消」的状态
      cancelStatus: [600],
      // 查到的出库单另存一份精简的给一单多复核看板用（同一张拣选单到了复核阶段，它要名下的包裹清单，有这一份就不用再查一遍）。
      // 存了超过这么多小时的删掉
      shareKeepHours: 48,
    },
    // 交易发货单列表这个接口查多了 WMS 会要求滑块验证。三个看板、所有标签页共用一本账（记在页面的 localStorage 里）：
    // 最近 windowMinutes 分钟里一共查了多少（请求数、带回来的出库单行数），到了上限剩下的留到以后的刷新再查；
    // 被要求滑块验证之后，所有看板、所有标签页一起停 holdMinutes 这么久再自动试（连着被拦，一次比一次停得久）。
    // 这几个数是 2026-12-12 先估的（当天实测一口气查两千来行就会被拦），等账本攒几天数再校准
    gate: { windowMinutes: 10, maxCalls: 20, maxRows: 1500, holdMinutes: [20, 40, 80], logKeep: 3000 },
    gapMs: 800, // 两次请求之间的间隔
    maxCalls: 300, // 一次刷新最多发多少个请求，超过就停
    // 查合流库位 / 应出库日期时 WMS 对某一张拣选单报错：记下来接着查别的。连着这么多张都报错就不再查（多半是接口本身有问题）
    failStreak: 3,
    errorRetryMinutes: 10, // 报过错的拣选单过这么久才重查，免得每次刷新都去撞同一个错
    // 连着 failStreak 张都报错 = 接口本身不通：这一项暂停这么久不查，自动刷新也不查；想马上重试，把上面对应的勾去掉再勾上
    pauseMinutes: 30,
    // WMS 要求做滑块验证时，接口只回这个编码、没有文字（{"code":10000}，50 毫秒就回）。
    // 2026-12-05、12-07 在真 WMS 上都遇到过：反查出库单的接口对哪张拣选单都只回它；这时打开「交易发货单」页面，
    // 页面会弹出「请完成下列验证后继续」的拼图滑块，人拖完之后同样的请求又正常了（和请求写法无关）。
    // 脚本是在后台发请求，弹不出滑块，也不该替人过验证：遇到它就立刻停查这一项。
    // 合流库位那一项不自动重试，等人在 WMS 页面上做完验证、把对应的勾去掉再勾上才接着查；
    // 应出库日期那一项（交易发货单接口）照上面 gate 的做法：所有看板一起停一段时间，到点自动再试（2026-12-12 改的）
    verifyCodes: ['10000'],
    timeoutMs: 60000,
    // 卡片上的异常口径（用户 2026-12-09 定的），看板标卡片和定时播报用的是同一套。这里是默认值；页面上方可以改，改了记在这台电脑上。
    //   生产异常 = 卡片停在现在这个状态超过 blockHours 小时（卡片上「已 X」那个时间）
    //   UPH 异常 = 某个容器的拣货历时满 minMinutes 分钟、每小时拣的件数低于设定值
    alert: {
      pickUph: 110, // 拣货（一单多）：某个容器每小时拣的件数低于这个数就标红
      blockHours: 2, // 停在一个状态超过这么多小时算生产异常
      minMinutes: 10, // 历时不到这么多分钟的不算 UPH
    },
    autoMinutes: [0, 1, 3, 5, 15], // 自动刷新可选的间隔，0 = 关（15 分钟这一档是用户 2026-12-11 要加的）
    bizType: 'FBT',
    fallbackCountry: 'US',
    fallbackTimeZone: 'America/New_York',
  };

  // ---------- 字典 ----------

  // 拣选单状态（取自拣选单列表页的状态下拉框，顺序也照它）：300 已创建 / 303 待拣选 / 350 已分配 / 301 拣选中 / 302 已拣选 / 600 拣选取消
  const PICKED = 302;
  const PICK_STATUS = { 300: '已创建', 303: '待拣选', 350: '已分配', 301: '拣选中', 302: '已拣选', 600: '拣选取消' };
  // 还没开始拣的三种状态：看板上合成一个「待拣选」，卡片上另外标出 WMS 里是哪一种（用户 2026-12-07 定的）
  const PRE_PICK = [300, 303, 350];
  const TASK_STATUS = { 100: '已创建', 200: '待领取', 250: '已领取', 300: '处理中', 500: '已完成', 510: '异常完成' };
  const TASK_DONE = [500, 510];
  const TASK_NAME = { merge_in: '合流移入', merge_out: '合流移出', sorting: '播种', pick: '拣选' };
  // RCS 波次（集合单）状态，取自 RCS 页面自己的字典
  const RCS_STATE = { 10: '待执行', 20: '执行中', 30: '机分完成', 40: '波次完成', 42: '强制完成', 60: '暂停', 80: '挂起', 90: '取消' };
  // 卡片的状态，按作业流程的先后排
  const STATUS = [
    { key: 'waitpick', text: '待拣选', since: '创建', desc: '还没开始拣：WMS 里拣选单是「已创建」「待拣选」或「已分配」，卡片上标了是哪一种' },
    { key: 'picking', text: '拣选中', since: '开始拣选', desc: '还在拣，合流移入还没开始' },
    { key: 'picked', text: '已拣选', since: '拣选完成', desc: '拣完了，合流还没开始；无需播种的单拣完也停在这里' },
    { key: 'merging', text: '合流中', since: '开始合流', desc: '合流移入已经开始，还没全部完成' },
    { key: 'merged', text: '合流完成', since: '合流完成', desc: '合流移入任务全部完成，等移出' },
    { key: 'tosow', text: '待播种', since: '移出完成', desc: '等播种：合流移出任务全部完成；或者要播种的单只有一个容器，拣完不用合流' },
    { key: 'sowing', text: '播种中', since: '开始播种', desc: '自动播种看 RCS 正在执行；人工播种看播种任务已领取' },
  ];
  const STATUS_BY = {};
  STATUS.forEach((s, i) => { s.order = i; STATUS_BY[s.key] = s; });
  const SOW_MODE = { auto: '自动播种', manual: '人工播种', none: '无需播种', unknown: '播种方式未知' };
  // 拣选容器现在在哪一步
  const BOX_STATE = { picking: '拣选中', wait: '待合流', ining: '移入中', in: '在合流区', outing: '移出中', out: '已移出', plain: '' };

  // ---------- 纯计算（不碰页面，Node 下可单独测） ----------

  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const two = (n) => String(n).padStart(2, '0');
  const isDone = (t) => TASK_DONE.indexOf(num(t.status)) >= 0;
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

  // RCS 给的时间是「2026-12-02 00:58:37」这样的仓库当地时间，换成时间戳
  function localToEpoch(tz, text) {
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(String(text || ''));
    if (!m) return 0;
    const local = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000;
    let guess = local - tzOffset(tz, local);
    guess = local - tzOffset(tz, guess);
    return guess;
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

  // 仓库时区的日历日，带年份，跨年也能正确排序；显示时去掉年份
  function dayKey(sec, tz) {
    if (!num(sec)) return '';
    const p = tzParts(tz, num(sec));
    return p.y + '-' + two(p.mo) + '-' + two(p.d);
  }

  function durText(sec) {
    const m = Math.max(0, Math.floor(sec / 60));
    if (m < 60) return m + ' 分钟';
    const h = Math.floor(m / 60);
    if (h < 48) return h + ' 小时 ' + (m % 60) + ' 分';
    return Math.floor(h / 24) + ' 天 ' + (h % 24) + ' 小时';
  }

  function sowModeOf(p) {
    // 以「自动播种」那一列为准，空了再看拣选类型（1 先拣后分+人工播种 / 2 无需播种 / 3 先拣后分+自动播种）
    const key = String(p.auto_rebin_key || '');
    if (/^AutoRebin/i.test(key)) return 'auto';
    if (/^Manual/i.test(key)) return 'manual';
    const m = num(p.picking_mode);
    return m === 3 ? 'auto' : (m === 1 ? 'manual' : (m === 2 ? 'none' : 'unknown'));
  }

  const taskKind = (t) => (t.task_type === 'sorting' || t.task_type === 'pick' ? t.task_type : t.task_sub_type);
  const touchTs = (t) => Math.max(num(t.create_time), num(t.fetch_time), num(t.start_time), num(t.finish_time));
  const byNewest = (a, b) => touchTs(b) - touchTs(a) || (String(a.task_batch_no) < String(b.task_batch_no) ? 1 : -1);

  // 查合流库位要看哪一条任务的明细：没做完的合流移出（来源库位就是合流库位，待领取时也有），
  // 没有就看最近完成的合流移入（目标库位），再没有就看已领取的合流移入。
  // 合流移出全部完成 = 已经离开合流区，不查；合流移入还没人领取时库位还没分配，也不查
  function rbTarget(ins, outs) {
    if (outs.length && outs.every(isDone)) return null;
    return outs.filter((t) => !isDone(t)).sort(byNewest)[0] ||
      ins.filter(isDone).sort(byNewest)[0] ||
      ins.filter((t) => isStarted(t) && !isDone(t)).sort(byNewest)[0] || null;
  }

  // 从任务明细行里取合流库位：来源/目标库位里 RB 开头的那个；都不是 RB 开头时，合流移入取目标、合流移出取来源
  function rbOf(detailRows, task) {
    const found = [];
    const add = (v) => { if (v && found.indexOf(v) < 0) found.push(v); };
    (detailRows || []).forEach((r) => {
      const from = String(r.from_inventory_location_code || '');
      const to = String(r.to_inventory_location_code || '');
      if (/^RB/i.test(from)) add(from);
      else if (/^RB/i.test(to)) add(to);
      else add(task.task_sub_type === 'merge_in' ? to : from);
    });
    return found.join('、');
  }

  // 出库单算不算已取消：is_cancel 字段为真，或者状态编码在「已取消」的编码里
  function isCancelled(o, cancelCodes) {
    if (o.is_cancel === true || o.is_cancel === 1 || o.is_cancel === 'true') return true;
    return !!cancelCodes && cancelCodes.has(num(o.outbound_status));
  }

  // 一张拣选单名下的出库单 → 各应出库日期有多少张（已取消的不数，单独记个数）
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
      rows: (orders || []).length, // 接口返回了多少张出库单（含已取消的）；0 = 这张拣选单没有对应的出库单
    };
  }

  function buildCard(p, tasks, rcsRec, nowSec, tz, rbInfo, dueInfo) {
    const pickStatus = num(p.pick_order_status);
    const pre = PRE_PICK.indexOf(pickStatus) >= 0 ? 'waitpick' : ''; // 还没开始拣的单
    const ins = tasks.filter((t) => t.task_type === 'outbound_merge' && t.task_sub_type === 'merge_in');
    const outs = tasks.filter((t) => t.task_type === 'outbound_merge' && t.task_sub_type === 'merge_out');
    const sorts = tasks.filter((t) => t.task_type === 'sorting');
    const pickTs = tasks.filter((t) => t.task_type === 'pick');
    const stat = (list) => ({ total: list.length, done: list.filter(isDone).length, started: list.filter(isStarted).length });
    const mergeIn = stat(ins);
    const mergeOut = stat(outs);
    const sorting = stat(sorts);
    // 拣选容器：拣选单上挂的容器 + 合流任务里出现的容器（播种任务的容器是播种墙格口，不算）
    const codes = [];
    const addCode = (c) => { const s = String(c || '').trim(); if (s && codes.indexOf(s) < 0) codes.push(s); };
    String(p.pick_container || '').split(',').forEach(addCode);
    ins.concat(outs).concat(pickTs).forEach((t) => addCode(t.container_code));
    const sowMode = sowModeOf(p);
    // 要播种的拣选单（一单多）拣完后只有一个容器：不用合流，拣完就是「待播种」（用户 2026-12-04 定的）。
    // 还在拣的单容器数没定，不按这条判；无需播种的单不是一单多，也不按这条判
    const single = pickStatus === PICKED && codes.length === 1 && (sowMode === 'auto' || sowMode === 'manual');
    // 需不需要合流：有合流任务就是需要；没有任务时，单容器的不需要，其余看拣选单的 consolidation_type（1 需要 / 0 不需要）
    const hasMerge = ins.length + outs.length > 0;
    const needMerge = hasMerge ? true : (single ? false : (p.consolidation_type == null ? null : num(p.consolidation_type) === 1));
    const rcsState = rcsRec ? num(rcsRec.state) : 0;
    const rcsSowing = !!rcsRec && CONFIG.rcs.sowingStates.indexOf(rcsState) >= 0;
    const movedOut = mergeOut.total > 0 && mergeOut.done === mergeOut.total;

    let status;
    if (rcsSowing || sorting.started > 0) status = 'sowing';
    else if (single || movedOut) status = 'tosow';
    // 还在拣的单后面还会有容器进来，移入任务暂时全完成也不算合流完成
    else if (mergeIn.total && mergeIn.done === mergeIn.total && pickStatus === PICKED) status = 'merged';
    else if (mergeIn.started > 0 || mergeOut.started > 0) status = 'merging';
    else if (pickStatus === PICKED) status = 'picked';
    // 还没开始拣的：不管 WMS 里是已创建、待拣选还是已分配，都算「待拣选」
    else status = pre || 'picking';

    // 进入现在这个状态的时间，用来算「已经等了多久」
    const minOf = (list, f) => list.reduce((m, t) => { const v = f(t); return v && (!m || v < m) ? v : m; }, 0);
    const maxOf = (list, f) => list.reduce((m, t) => Math.max(m, f(t)), 0);
    const begin = (t) => num(t.fetch_time) || num(t.start_time) || num(t.create_time);
    let since = 0;
    let sinceText = STATUS_BY[status].since;
    if (status === 'sowing') since = (rcsSowing && localToEpoch(tz, rcsRec.startTime)) || minOf(sorts.filter(isStarted), begin);
    else if (status === 'tosow' && movedOut) since = maxOf(outs, (t) => num(t.finish_time));
    else if (status === 'tosow') { since = num(p.pick_end_time); sinceText = '拣选完成'; } // 单容器：从拣完开始等播种
    else if (status === 'merged') since = maxOf(ins, (t) => num(t.finish_time));
    else if (status === 'merging') since = minOf(ins.concat(outs).filter(isStarted), begin);
    else if (status === 'picked') since = num(p.pick_end_time);
    // 还没开始拣的：什么时候变成现在这个状态查不到，从创建时间算起
    else if (status === pre) since = num(p.create_time);
    else since = num(p.pick_start_time);

    const latest = (list, code) => list.filter((t) => t.container_code === code).sort(byNewest)[0];
    // 容器的拣选情况（拣选任务一个容器一条）：拣选员、已拣 / 应拣件数；
    // 拣选用时的起点是任务的拣选开始时间（start_time），不是领取时间（用户 2026-12-09 改的；12-04 原来定的是领取时间）：
    // 拣完的 = 开始拣选到完成，还在拣的 = 开始拣选到现在；领了还没开始拣的没有用时，单独算一种「已领取」，
    // 另外记它从领取到现在已经多久没开始（waitSec，用户 2026-12-09 要的）
    const pickInfo = (code) => {
      const list = pickTs.filter((t) => t.container_code === code);
      if (!list.length) return null;
      const started = list.filter(isStarted);
      const done = list.every(isDone);
      const from = minOf(started, (t) => num(t.start_time));
      const fetched = minOf(started, (t) => num(t.fetch_time));
      const to = done ? maxOf(list, (t) => num(t.finish_time)) : 0;
      const state = done ? 'done' : (!started.length ? 'wait' : (from ? 'doing' : 'claimed')); // 拣完 / 没人领取 / 还在拣 / 领了还没开始拣
      // 拣选员 = 任务的操作人；没人领取的任务上那个名字不是拣选的人，不算
      const pickers = [];
      started.forEach((t) => { const o = String(t.operator || '').trim(); if (o && pickers.indexOf(o) < 0) pickers.push(o); });
      return {
        picker: pickers.join('、'),
        picked: list.reduce((n, t) => n + num(t.actual_qty), 0),
        expect: list.reduce((n, t) => n + num(t.expected_qty), 0),
        state,
        from, to, fetched,
        sec: from ? Math.max(0, (done ? (to || from) : nowSec) - from) : 0,
        waitSec: state === 'claimed' && fetched ? Math.max(0, nowSec - fetched) : 0, // 领了之后到现在一直没开始拣的时间
        task: list.slice().sort(byNewest)[0],
      };
    };
    // 还没人领取的拣选任务没有容器，单独记个数
    const idleTs = pickTs.filter((t) => !String(t.container_code || '').trim() && !isStarted(t));

    const containers = codes.map((code) => {
      const mi = latest(ins, code);
      const mo = latest(outs, code);
      const pick = pickInfo(code);
      let state;
      let task = null;
      if (mo && isDone(mo)) { state = 'out'; task = mo; }
      else if (mo && isStarted(mo)) { state = 'outing'; task = mo; }
      else if (mi && isDone(mi)) { state = 'in'; task = mi; }
      else if (mi && isStarted(mi)) { state = 'ining'; task = mi; }
      else if (mi) { state = 'wait'; task = mi; }
      else if (mo) { state = 'in'; task = mo; }
      else if (needMerge) state = pickStatus === PICKED || (pick && pick.state === 'done') ? 'wait' : 'picking';
      else state = 'plain';
      return { code, state, stateText: BOX_STATE[state], task, pick };
    });

    const target = rbTarget(ins, outs);
    const rbTask = target ? target.task_batch_no : '';
    return {
      pickNo: p.pick_order_no,
      status,
      statusText: STATUS_BY[status].text,
      pickStatus,
      pickStatusText: PICK_STATUS[pickStatus] || String(pickStatus), // WMS 里拣选单自己的状态
      prePick: !!pre,
      created: num(p.create_time),
      sowMode,
      single,
      needMerge,
      orders: num(p.outbound_order_num),
      items: num(p.pick_item_num),
      wave: p.wave_order_no || '',
      pickStart: num(p.pick_start_time),
      pickEnd: num(p.pick_end_time),
      mergeIn, mergeOut, sorting,
      pickTasks: pickTs.length,
      pickIdle: { n: idleTs.length, expect: idleTs.reduce((n, t) => n + num(t.expected_qty), 0) },
      rcs: rcsRec ? { state: rcsState, stateText: RCS_STATE[rcsState] || String(rcsRec.state), actual: num(rcsRec.orderActualQty), expect: num(rcsRec.orderExpectQty), start: rcsRec.startTime || '' } : null,
      containers,
      since,
      sinceText,
      waited: since ? Math.max(0, nowSec - since) : 0,
      rbTask,
      rbTaskRef: target,
      rb: rbInfo && rbInfo.loc ? rbInfo.loc : '',
      // 这条任务查过了但没查到库位：不重复查，等要查的任务换了再查
      rbChecked: !!(rbInfo && (rbInfo.loc || rbInfo.task === rbTask)),
      // 各应出库日期的出库单数：{ days: [{ day, n }], total, cancelled, noDate, at }，还没查到时是 null
      due: dueInfo || null,
    };
  }

  // 「待拣选」的卡片里，WMS 状态是已创建 / 待拣选 / 已分配的各有几张：[{ code, text, n }]，没有的不列
  function preBreakdown(cards) {
    return PRE_PICK.map((code) => ({ code, text: PICK_STATUS[code], n: cards.filter((c) => c.status === 'waitpick' && c.pickStatus === code).length }))
      .filter((x) => x.n > 0);
  }
  const preText = (list) => list.map((x) => x.text + ' ' + x.n + ' 张').join(' · ');

  // picks：拣选单列表的原始记录；tasks：合流 + 播种任务；rcsList：RCS 波次列表（no = 拣选单号）；
  // rbMap：拣选单号 → { loc, task }，已经查到的合流库位；dueMap：拣选单号 → 各应出库日期的出库单数
  function buildBoard(picks, tasks, rcsList, nowSec, tz, rbMap, dueMap) {
    const byPick = new Map();
    (tasks || []).forEach((t) => {
      if (!byPick.has(t.releated_order_no)) byPick.set(t.releated_order_no, []);
      byPick.get(t.releated_order_no).push(t);
    });
    const rcsBy = new Map();
    (rcsList || []).forEach((r) => rcsBy.set(String(r.no), r));
    const all = (picks || []).map((p) => buildCard(p, byPick.get(p.pick_order_no) || [], rcsBy.get(p.pick_order_no), nowSec, tz,
      rbMap && rbMap.get(p.pick_order_no), dueMap && dueMap.get(p.pick_order_no)));
    // 同一状态里等得最久的排前面，没有时间的排最后
    all.sort((a, b) => STATUS_BY[a.status].order - STATUS_BY[b.status].order ||
      (a.since || Infinity) - (b.since || Infinity) || String(a.pickNo).localeCompare(String(b.pickNo)));
    // 反查过、一张出库单都没有的拣选单不显示，也不计数（用户 2026-12-03 定的）。
    // 还没查过的照常显示；出库单全是已取消的也照常显示（它有对应的出库单）
    const isEmpty = (c) => CONFIG.due.hideEmpty && !!c.due && c.due.rows === 0;
    const cards = all.filter((c) => !isEmpty(c));
    const hiddenCards = all.filter(isEmpty);
    const counts = {};
    STATUS.forEach((s) => { counts[s.key] = 0; });
    cards.forEach((c) => { counts[c.status]++; });
    return { cards, hiddenCards, counts, preCounts: preBreakdown(cards), total: cards.length, nowSec, tz };
  }

  // 一张卡片上有哪些应出库日期（已取消的出库单不算）。一个都没有 = 还没查 / 没查到 / 出库单全取消了或没有应出库时间，归到「未查到」
  const DUE_NONE = 'none';
  function dueKeys(c) {
    const days = c.due && c.due.days ? c.due.days.map((x) => x.day) : [];
    return days.length ? days : [DUE_NONE];
  }

  // 卡片过不过筛选：状态（没选 = 全部）、应出库日期（没选 = 全部；选了几个就看包含其中任意一个的）、播种方式、搜索（拣选单号 / 容器号 / 合流库位）
  function cardVisible(c, f) {
    if (f.status && f.status.size && !f.status.has(c.status)) return false;
    if (f.due && f.due.size && !dueKeys(c).some((k) => f.due.has(k))) return false;
    if (f.sow && f.sow !== 'all' && c.sowMode !== f.sow) return false;
    const q = String(f.q || '').trim().toLowerCase();
    if (!q) return true;
    return String(c.pickNo).toLowerCase().indexOf(q) >= 0 || String(c.rb).toLowerCase().indexOf(q) >= 0 ||
      c.containers.some((b) => b.code.toLowerCase().indexOf(q) >= 0);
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

  // 这些拣选单名下的任务：默认查合流、播种两类；types 传别的就查别的（拣选任务单独查一次）
  async function collectTasks(fetchPage, pickNos, win, onProgress, types, label) {
    const wanted = new Set(pickNos);
    const taskMap = new Map();
    let missing = 0;
    const size = CONFIG.task.batchSize;
    const batches = Math.ceil(pickNos.length / size);
    for (let i = 0; i < pickNos.length; i += size) {
      const chunk = pickNos.slice(i, i + size);
      const which = (label || '任务') + ' 第 ' + (Math.floor(i / size) + 1) + ' / ' + batches + ' 批 ';
      const cond = (range) => ({ releated_order_no_list: chunk, create_time_range: range, task_type_list: types || CONFIG.task.types });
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

  // 按拣选单号反查名下的出库单：一次查 pickNos 这几张（单号用逗号拼），翻页拉完，再按拣选单分开
  async function collectDue(fetchPage, pickNos) {
    const size = CONFIG.due.pageSize;
    const seen = new Set();
    const by = new Map(pickNos.map((no) => [no, []]));
    let pages = 1;
    let total = 0;
    let calls = 0;
    for (let page = 1; page <= pages && page <= CONFIG.due.maxPages; page++) {
      const data = await fetchPage({ pick_order_codes: pickNos.join(','), pagination: { page, size } });
      calls++;
      const list = (data.data && data.data.list) || data.list || [];
      const pg = data.pagination || {};
      total = num(pg.total) || total;
      const known = num(pg.total_page) || (total ? Math.ceil(total / size) : 0);
      pages = known || (list.length >= size ? page + 1 : page);
      list.forEach((o) => {
        // 翻页期间有单变动时同一张单可能出现两次，按出库单号去重
        const key = o.consignment_order_no || (page + ':' + seen.size);
        if (seen.has(key)) return;
        seen.add(key);
        const owner = pickNos.length === 1 ? pickNos[0] : o.pick_order_no;
        if (by.has(owner)) by.get(owner).push(o);
      });
      if (!list.length) break;
    }
    return { by, calls, total: total || seen.size, complete: seen.size >= total };
  }

  // ---------- 卡片上的异常（看板标卡片、定时播报都用这一套） ----------

  // 历时满 minMinutes 分钟才算每小时做多少；不到的返回 null（不算）
  function uphOf(qty, sec, minMinutes) {
    return sec > 0 && sec >= minMinutes * 60 ? qty / (sec / 3600) : null;
  }

  // 一张卡片上的异常。口径是用户 2026-12-09 定的，数在 a 里（CONFIG.alert 是默认值，页面上方可以改）：
  //   生产异常 prod = 卡片停在现在这个状态超过 a.blockHours 小时。
  //     「已拣选」又明确不用合流的单（无需播种的、只有一个容器的）不算：它拣完本来就停在这一步，不是卡在合流上（这一条是我定的）
  //   UPH 异常 = 某个容器每小时拣的件数低于设定值：已拣件数 ÷ 拣选用时（从开始拣选算起，拣完的算到完成、还在拣的算到现在）
  // 返回 { prod, boxes: 容器号 → { uph, low }, uph: 有没有容器偏低 }
  function cardFlags(c, a) {
    const boxes = new Map();
    (c.containers || []).forEach((b) => {
      const k = b.pick;
      if (!k) return;
      const u = uphOf(k.picked, k.sec, a.minMinutes);
      if (u != null) boxes.set(b.code, { uph: u, low: u < a.pickUph });
    });
    let low = false;
    boxes.forEach((x) => { if (x.low) low = true; });
    return { prod: c.waited > a.blockHours * 3600 && !(c.status === 'picked' && c.needMerge === false), boxes, uph: low };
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
      if (f.prod) add('prod', c.status, c.statusText + '已 ' + durText(c.waited) + '（超过 ' + a.blockHours + ' 小时）' + (c.rb ? '，合流库位 ' + c.rb : ''));
      (c.containers || []).forEach((b) => {
        const x = f.boxes.get(b.code);
        if (!x || !x.low) return;
        const k = b.pick;
        add('uph', 'pick', '容器 ' + b.code + (k.picker ? '（' + k.picker + '）' : '') + ' 拣了 ' + durText(k.sec) + '，' + k.picked + ' / ' + k.expect + ' 件，每小时 ' +
          Math.round(x.uph) + ' 件（低于 ' + a.pickUph + '）', b.code);
      });
    });
    return out;
  }

  // ---------- 交易发货单接口的公用账本（合流 / 一单多复核 / 一单一三个看板脚本里这一段是一样的） ----------
  // log：最近发过的请求，每条 [时间, 带回来几行, 哪个看板, 是不是被要求滑块验证（1 / 0）]
  // hold：被要求滑块验证之后，所有看板、所有标签页一起停到这个时间；level：连着被拦了几次
  const BOARD_ID = 'merge';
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
    module.exports = { buildAlerts, cardFlags, uphOf, CONFIG, STATUS, PRE_PICK, buildBoard, buildCard, cardVisible, collectPicks, collectTasks, collectDue, dueSummary, isCancelled, dayKey,
      rbTarget, rbOf, sowModeOf, taskWindow, localToEpoch, fmtTime, durText, tieTimes, gate };
    return;
  }

  // ---------- 页面环境 ----------

  // 在 RCS 自己的页面上，脚本只做一件事：把 RCS 的登录令牌存一份到油猴的存储里，给 WMS 页面查播种状态用。
  // 令牌在 RCS 页面的 localStorage.userState.token 里，约一个月过期；它只会被发回 RCS 这一台主机，不显示、不导出
  if (location.host === CONFIG.rcs.host) {
    const save = () => {
      try {
        const us = JSON.parse(localStorage.getItem('userState') || 'null');
        const token = us && typeof us.token === 'string' ? us.token : '';
        if (token && gm.get && gm.set && gm.get(CONFIG.rcs.tokenKey, '') !== token) gm.set(CONFIG.rcs.tokenKey, token);
      } catch (e) { /* 没登录或存储格式变了，就不存 */ }
    };
    save();
    setInterval(save, 15000); // 页面不刷新也可能重新登录，隔一会儿再看一眼
    return;
  }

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
  // 真页面上字典是存在 text.xxxx 这个键下的一大段 JSON 里（2026-12-03 核对过，读出来 600 = 已取消）；
  // 键本身叫 wms_outbound_status_编码 的存法也顺手认一下。认不出来也不要紧，脚本顶部列的编码和出库单自己的 is_cancel 字段照样管用
  let cancelCodesCache = null;
  function cancelStatusCodes() {
    if (cancelCodesCache) return cancelCodesCache;
    const codes = new Set(CONFIG.due.cancelStatus);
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

  // 向交易发货单列表发的请求都走这里，每一个都记到公用账本上：查成了记这一页带回来几行；
  // 被要求滑块验证记一笔「被拦」（所有看板、所有标签页跟着一起停）；别的报错不记。
  // byHand：是人在卡片上点的（重查 / 待查），不是整个看板刷新带出来的
  const dueFetcher = (call, byHand) => async (body) => {
    let data;
    try {
      data = await call(CONFIG.due.apiPath, body, { 'agw-js-conv': 'str' });
    } catch (err) {
      if (err && err.verify) gate.note(0, true);
      throw err;
    }
    gate.note(((data.data && data.data.list) || data.list || []).length, false, byHand);
    return data;
  };
  // 应出库日期那一项被要求滑块验证之后停到什么时候：照公用账本上记的（所有看板、所有标签页一起停到那时候，到点自动再试）。
  // 账本存不了的时候，这个标签页自己也照第一档停
  function dueHoldUntil() {
    const h = gate.read().hold;
    return h > Date.now() ? h : Date.now() + CONFIG.gate.holdMinutes[0] * 60000;
  }

  // ---------- RCS 查询（哪些拣选单正在播种）----------

  // RCS 在仓库内网、是 http，WMS 页面自己访问不了（https 页面不能请求 http，也跨域），只能走油猴的 GM_xmlhttpRequest。
  // 接口必须带 token 头（只带 Cookie 会回 No autorizado），令牌是脚本在 RCS 页面上存下来的那一份
  function rcsGet(pathAndQuery) {
    return new Promise((resolve, reject) => {
      if (!gm.xhr || !gm.get) { reject(fail('RCS_NO_GM')); return; }
      const token = gm.get(CONFIG.rcs.tokenKey, '');
      if (!token) { reject(fail('RCS_NO_TOKEN')); return; }
      gm.xhr({
        method: 'GET',
        url: CONFIG.rcs.origin + pathAndQuery,
        headers: { Accept: 'application/json, text/plain, */*', token },
        timeout: CONFIG.rcs.timeoutMs,
        onload: (res) => {
          let json = null;
          try { json = JSON.parse(res.responseText); } catch (e) { /* 不是 JSON，下面按格式不对处理 */ }
          if (!json) { reject(fail('RCS_BAD', String(res.status))); return; }
          if (String(json.code) !== '200' || !json.data) {
            const msg = String(json.message || json.code || '');
            reject(fail(/autoriz|unauthor|token|登录|授权/i.test(msg) ? 'RCS_AUTH' : 'RCS_API', msg));
            return;
          }
          resolve(json.data);
        },
        onerror: () => reject(fail('RCS_NETWORK')),
        ontimeout: () => reject(fail('RCS_NETWORK')),
      });
    });
  }

  function rcsErrorText(err) {
    const code = err && err.code;
    const home = CONFIG.rcs.origin + '/system/';
    if (code === 'RCS_NO_GM') return '脚本不是通过油猴运行的，查不了 RCS';
    if (code === 'RCS_NO_TOKEN') return '还没有 RCS 的登录信息，请在这个浏览器里打开一次 RCS（' + home + '）并登录，再回来点「刷新」';
    if (code === 'RCS_AUTH') return 'RCS 登录已过期，请重新登录 RCS（' + home + '），再回来点「刷新」';
    if (code === 'RCS_NETWORK') return '连不上 RCS（' + CONFIG.rcs.origin + '），这台电脑可能不在仓库内网';
    if (code === 'RCS_API' || code === 'RCS_BAD') return 'RCS 返回错误 ' + (err.detail || '');
    return 'RCS 查询出错 ' + (err && err.message ? err.message : String(err));
  }

  // 查 RCS 的波次列表（不带条件，列表里基本就是当前在跑的波次）。查不到不算整次刷新失败，只是自动播种的单看不出播种中
  async function loadRcs() {
    try {
      const list = [];
      let pages = 1;
      for (let p = 1; p <= pages && p <= CONFIG.rcs.maxPages; p++) {
        const data = await rcsGet(CONFIG.rcs.apiPath + '?current=' + p + '&size=' + CONFIG.rcs.pageSize);
        (data.records || []).forEach((r) => list.push(r));
        pages = Math.max(1, num(data.pages));
      }
      return { ok: true, list, reason: '' };
    } catch (err) {
      return { ok: false, list: [], reason: rcsErrorText(err) };
    }
  }

  // 一次刷新：拣选单 → 它们的合流、播种任务 → 拣选任务 → RCS
  async function runBoard(run, call, onProgress) {
    const tz = warehouseTz();
    const nowSec = Math.floor(Date.now() / 1000);
    const whCode = stored('WAREHOUSE_CODE');
    const pk = await collectPicks((body) => call(CONFIG.pick.apiPath, body, { 'agw-js-conv': 'str' }), onProgress);
    const pickNos = pk.list.map((p) => p.pick_order_no);
    const fetchTasks = (body) => call(CONFIG.task.apiPath, body);
    const win = taskWindow(tz, nowSec);
    const tk = await collectTasks(fetchTasks, pickNos, win, onProgress);
    // 拣选任务单独查：万一这类任务查不了，卡片照常出，只是容器上没有件数和用时
    let pt = { tasks: [], missing: 0, ok: true, reason: '' };
    try {
      pt = Object.assign(await collectTasks(fetchTasks, pickNos, win, onProgress, CONFIG.task.pickTypes, '拣选任务'), { ok: true, reason: '' });
    } catch (err) {
      // WMS 要求滑块验证时整次刷新停下（和拣选单、任务列表被要求验证时一样），不当成「拣选任务没查到」带过去
      if (err && (err.code === 'CANCELLED' || err.code === 'TOO_MANY' || err.verify)) throw err;
      pt = { tasks: [], missing: 0, ok: false, reason: errorText(err) };
    }
    // 没有自动播种的拣选单时不用问 RCS
    let rcs = { ok: true, list: [], reason: '', skipped: true };
    if (pk.list.some((p) => sowModeOf(p) === 'auto')) {
      onProgress('RCS 播种状态');
      rcs = await loadRcs();
    }
    return { picks: pk.list, pickTruncated: pk.truncated, tasks: tk.tasks.concat(pt.tasks), taskMissing: tk.missing + pt.missing,
      pickTasks: { ok: pt.ok, reason: pt.reason, n: pt.tasks.length }, rcs, tz, whCode, asOf: nowSec, warehouse: stored('WAREHOUSE_NAME') };
  }

  // ---------- 界面 ----------

  const UI_CSS = [
    ':host { all: initial; }',
    '* { box-sizing: border-box; font-family: "Segoe UI", "Microsoft YaHei", Arial, sans-serif; }',
    // 平时只露出一条窄边，鼠标移上去才整条滑出，不挡 WMS 表格右侧的操作列
    '.tab { position: fixed; right: 0; top: 26%; z-index: 2147483000; writing-mode: vertical-rl; padding: 14px 7px 14px 14px;',
    '  background: #c2570c; color: #fff; font-size: 13px; letter-spacing: 2px; border-radius: 8px 0 0 8px;',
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
    '.hb.pri { background: #c2570c; border-color: #c2570c; font-weight: 600; }',
    '.hb.pri:hover { background: #a3470a; }',
    '.hb:disabled { opacity: 0.4; cursor: default; pointer-events: none; }',
    '.bd { flex: 1; min-height: 0; overflow: auto; padding: 14px 20px 24px; display: flex; flex-direction: column; gap: 14px; }',
    '.st { font-size: 13px; line-height: 1.5; padding: 8px 14px; border-radius: 8px; white-space: pre-line; }',
    '.st.idle { background: #e5e6eb; color: #4e5969; }',
    '.st.loading { background: #e8f3ff; color: #165dff; }',
    '.st.ok { background: #e8ffea; color: #00761c; }',
    '.st.warn { background: #fff7e8; color: #b25e00; }',
    '.st.err { background: #ffece8; color: #c9190c; }',
    '.bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }',
    '.bar input[type=text] { font-size: 13px; padding: 6px 10px; border: 1px solid #c9cdd4; border-radius: 6px; width: 250px; outline: none; background: #fff; color: #1d2129; }',
    '.bar input[type=text]:focus { border-color: #c2570c; }',
    '.bar select { font-size: 13px; padding: 6px 8px; border: 1px solid #c9cdd4; border-radius: 6px; background: #fff; color: #1d2129; }',
    '.bar label { display: flex; align-items: center; gap: 5px; cursor: pointer; user-select: none; }',
    '.bar .sp { margin-left: auto; }',
    // 每种状态一套颜色：--c 主色，--bg 卡片底色，--bd 卡片边线
    '.s-waitpick { --c: #0e8f9c; --bg: #eefafb; --bd: #a9dde3; }',
    '.s-picking { --c: #6b7785; --bg: #f7f8fa; --bd: #dfe2e8; }',
    '.s-picked { --c: #1d6fe0; --bg: #edf4ff; --bd: #c5dbfa; }',
    '.s-merging { --c: #d9730d; --bg: #fff4e6; --bd: #f7d7ae; }',
    '.s-merged { --c: #17914f; --bg: #e9f9ef; --bd: #b7e6c9; }',
    '.s-tosow { --c: #7b3fd4; --bg: #f4edff; --bd: #d9c7f7; }',
    '.s-sowing { --c: #cf2f79; --bg: #ffeef6; --bd: #f7c3da; }',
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
    '.sec { display: flex; flex-direction: column; gap: 10px; }',
    '.sh { display: flex; align-items: center; gap: 8px; font-size: 15px; font-weight: 600; padding-top: 4px; }',
    '.sh .cnt { font-variant-numeric: tabular-nums; }',
    '.sh .d { font-size: 12px; color: #86909c; font-weight: 400; margin-left: 6px; }',
    '.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(420px, 1fr)); gap: 12px; }',
    '.pc { background: var(--bg); border: 1px solid var(--bd); border-left: 6px solid var(--c); border-radius: 8px; padding: 10px 12px 12px;',
    '  display: flex; flex-direction: column; gap: 7px; min-width: 0; }',
    // 还没开始拣的卡片用虚线边，一眼和已经在作业的分开
    '.pc.notyet { border-style: dashed; border-left-style: solid; }',
    // 异常卡片：醒目的红框，右上角标出是生产异常还是 UPH 异常（用户 2026-12-09 要的）
    '.pc.alert { border: 2px solid #e0241b; border-left: 6px solid var(--c); box-shadow: 0 0 0 3px rgba(224, 36, 27, 0.22); }',
    '.ab { margin-left: auto; padding: 2px 8px; border-radius: 4px; font-size: 12px; font-weight: 700; color: #fff; white-space: nowrap; }',
    '.ab.t-prod { background: #e0241b; }',
    '.ab.t-uph { background: #b4470a; }',
    '.ab + .ab, .ab + .sub, .ab + .badge { margin-left: 0; }',
    '.uph { font-variant-numeric: tabular-nums; font-weight: 600; color: #4e5969; white-space: nowrap; text-align: right; }',
    '.uph.low { color: #e0241b; font-weight: 700; }',
    '.line .red { color: #e0241b; font-weight: 700; }',
    '.bar.cfg { gap: 6px; color: #4e5969; }',
    '.bar.cfg .cl { display: inline; padding: 0; border: 0; font-weight: 600; color: #1d2129; margin-right: 4px; }',
    '.bar.cfg input[type=number] { width: 62px; padding: 4px 6px; border: 1px solid #c9cdd4; border-radius: 6px; font-size: 13px; text-align: right; background: #fff; color: #1d2129; }',
    '.bar.cfg .lk { color: #1d6fe0; cursor: pointer; text-decoration: underline; margin-left: 6px; }',
    '.bar.cfg .n-prod { color: #e0241b; font-weight: 700; }',
    '.bar.cfg .n-uph { color: #b4470a; font-weight: 700; }',
    '.ph { display: flex; align-items: center; gap: 8px; }',
    '.no { font-size: 16px; font-weight: 700; font-variant-numeric: tabular-nums; }',
    '.no .pre { color: #86909c; font-weight: 400; font-size: 12px; }',
    // 待拣选的卡片上，WMS 里是已创建 / 待拣选 / 已分配哪一种：三种各一个颜色
    '.sub { margin-left: auto; padding: 2px 9px; border-radius: 999px; border: 1px solid var(--pc, #86909c); color: var(--pc, #4e5969); background: #fff;',
    '  font-size: 12px; font-weight: 600; white-space: nowrap; }',
    '.sub + .badge { margin-left: 0; }',
    '.sub.p300 { --pc: #8d6e63; }',
    '.sub.p303 { --pc: #0e8f9c; }',
    '.sub.p350 { --pc: #a67c00; }',
    '.sh .d b { font-weight: 600; color: #4e5969; }',
    '.badge { margin-left: auto; padding: 3px 11px; border-radius: 999px; background: var(--c); color: #fff; font-size: 13px; font-weight: 600; white-space: nowrap; }',
    '.meta { display: flex; flex-wrap: wrap; gap: 4px 6px; align-items: center; font-size: 12px; color: #4e5969; }',
    '.tag { padding: 1px 7px; border-radius: 4px; background: rgba(0,0,0,0.06); white-space: nowrap; }',
    '.tag.auto { background: #1d2129; color: #fff; }',
    '.line { font-size: 13px; line-height: 1.5; }',
    '.line b { font-variant-numeric: tabular-nums; }',
    '.line .wt { color: var(--c); font-weight: 700; }',
    '.rb b { font-size: 17px; }',
    // 各应出库日期的出库单数：已经过了的日期标红，今天的加深
    '.due { display: flex; flex-wrap: wrap; gap: 5px 6px; align-items: center; font-size: 12px; }',
    '.due .lab { color: #4e5969; margin-right: 2px; }',
    '.dd { padding: 2px 8px; border-radius: 6px; background: #fff; border: 1px solid #d5d9df; font-variant-numeric: tabular-nums; white-space: nowrap; }',
    '.dd b { font-size: 14px; }',
    '.dd.late { background: #fff1f0; border-color: #f3b0a9; color: #c9190c; }',
    '.dd.today { border-color: #4e5969; }',
    '.muted { color: #86909c; }',
    '.relook { margin-left: auto; color: #86909c; font-size: 11px; cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }',
    '.relook:hover { color: #1d2129; }',
    // 「待查」：出库单是限量慢慢查的，还没轮到的卡片点一下只查这一张
    '.due .go { cursor: pointer; text-decoration: underline; text-underline-offset: 2px; }',
    '.due .go:hover { color: #1d2129; }',
    '.prog { display: flex; flex-wrap: wrap; gap: 4px 14px; font-size: 12px; color: #4e5969; }',
    '.prog b { color: #1d2129; font-variant-numeric: tabular-nums; }',
    // 拣选容器一行一个，五列对齐：容器号 / 拣选员 / 已拣 ÷ 应拣件数 / 拣选用时 / 容器在哪一步。拣选员那一列吃剩下的宽度，放不下就省略
    '.cl { display: grid; grid-template-columns: auto minmax(0, 1fr) auto auto auto auto; gap: 4px 10px; padding-top: 7px; border-top: 1px dashed var(--bd); }',
    '.cl .lab, .cl .idle { grid-column: 1 / -1; font-size: 12px; color: #86909c; }',
    // 容器那一行圆点和文字的颜色跟着容器自己在哪一步，不跟卡片
    '.cc { --k: #a9aeb8; grid-column: 1 / -1; display: grid; grid-template-columns: subgrid; align-items: center; padding: 3px 8px; border-radius: 6px;',
    '  background: #fff; border: 1px solid #d5d9df; font-size: 12px; font-variant-numeric: tabular-nums; white-space: nowrap; }',
    '.cc .cn { display: flex; align-items: center; gap: 5px; font-weight: 600; }',
    '.cc .cp { min-width: 0; overflow: hidden; text-overflow: ellipsis; color: #4e5969; }',
    '.cc .cn::before { content: ""; flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--k); }',
    '.cc .cq { text-align: right; color: #4e5969; }',
    '.cc .cq b { color: #1d2129; }',
    // 拣选用时：拣完的黑色，还在拣的红色
    '.cc .ct { text-align: right; font-weight: 600; }',
    '.cc .ct.done { color: #1d2129; }',
    '.cc .ct.doing { color: #e0241b; }',
    '.cc .ct.none { color: #86909c; font-weight: 400; }',
    // 领了还没开始拣：字是灰的，到现在没开始的时间用橙色标出来
    '.cc .ct.claimed { color: #86909c; font-weight: 400; white-space: nowrap; }',
    '.cc .ct.claimed b { color: #d9730d; font-weight: 600; }',
    '.cc i { font-style: normal; font-size: 11px; color: var(--k); font-weight: 600; text-align: right; }',
    '.cc.b-picking { --k: #6b7785; }',
    '.cc.b-wait { --k: #1d6fe0; }',
    '.cc.b-ining { --k: #d9730d; }',
    '.cc.b-in { --k: #17914f; }',
    '.cc.b-outing { --k: #7b3fd4; border-style: dashed; }',
    '.cc.b-out { --k: #7b3fd4; }',
    '.cc.hit { outline: 2px solid #f53f3f; outline-offset: 1px; }',
    '.empty { color: #86909c; padding: 30px 8px; text-align: center; font-size: 14px; }',
    '.hint { color: #86909c; font-size: 12px; line-height: 1.6; }',
  ].join('\n');

  const host = document.createElement('div');
  host.id = 'ttp-merge-board-host';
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

  // 记住的选项：自动刷新间隔、要不要查合流库位。优先存在油猴里，没有油猴时存在页面的 localStorage
  const PREFS_KEY = 'ttpMergeBoardPrefs';
  function loadPrefs() {
    let raw = '';
    try { raw = gm.get ? gm.get(PREFS_KEY, '') : (localStorage.getItem(PREFS_KEY) || ''); } catch (e) { /* 读不到就用默认 */ }
    let saved = {};
    try { saved = JSON.parse(raw || '{}') || {}; } catch (e) { /* 存坏了就用默认 */ }
    return { auto: CONFIG.autoMinutes.indexOf(num(saved.auto)) >= 0 ? num(saved.auto) : 0, showRb: saved.showRb !== false, showDue: saved.showDue !== false,
      alert: alertPrefs(saved.alert) };
  }
  // 页面上方改过的异常口径：只认大于 0 的数，没改过或填得不对的用默认值
  function alertPrefs(saved) {
    const out = {};
    ['pickUph', 'blockHours'].forEach((k) => { const v = Number(saved && saved[k]); out[k] = Number.isFinite(v) && v > 0 ? v : CONFIG.alert[k]; });
    return out;
  }
  function savePrefs() {
    const raw = JSON.stringify(state.prefs);
    try { if (gm.set) gm.set(PREFS_KEY, raw); else localStorage.setItem(PREFS_KEY, raw); } catch (e) { /* 存不了就算了，只是下次要重选 */ }
  }

  // data：最近一次刷新拉回来的原始数据；rb：拣选单号 → 合流库位；due：拣选单号 → 各应出库日期的出库单数；
  // board：按当前时间算好的卡片
  const state = {
    run: null, data: null, board: null, rb: new Map(), due: new Map(),
    // 查合流库位 / 应出库日期时报过错的拣选单：拣选单号 → { at, text }
    rbErr: new Map(), dueErr: new Map(), lastError: null,
    // 接口连着报错后暂停查询：{ until, text }；WMS 要求滑块验证时是 { until: Infinity, text, verify: true }，一直停到人重新勾选。
    // 应出库日期那一项被要求验证时 until 不是 Infinity，是公用账本上的停查时间（见 dueHoldUntil），到点自动再试
    rbPause: null, duePause: null,
    // due：选中的应出库日期（'2026-12-05' 这样的日期，或 DUE_NONE = 未查到），空 = 全部
    filter: { status: new Set(), due: new Set(), sow: 'all', q: '' },
    prefs: { auto: 0, showRb: true, showDue: true },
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

  // 没有对应出库单的拣选单记在油猴存储里（拣选单号 → 查的时间）：下次打开看板它们直接不显示，也不用每次都去反查
  const EMPTY_KEY = 'ttpMergeBoardEmptyPicks';
  function loadEmptyPicks() {
    let saved = {};
    try { saved = JSON.parse((gm.get ? gm.get(EMPTY_KEY, '') : localStorage.getItem(EMPTY_KEY)) || '{}') || {}; } catch (e) { /* 读不到就当没记过 */ }
    Object.keys(saved).forEach((no) => {
      const at = num(saved[no]);
      if (at) state.due.set(no, { days: [], total: 0, cancelled: 0, noDate: 0, rows: 0, at });
    });
  }
  // 刚建不到一天、还没开始拣的单：反查不到出库单可能只是出库单还没挂上，不当老单记，照平常的间隔重查
  function freshPre(c) {
    return !!c.prePick && !!c.created && Date.now() / 1000 - c.created < CONFIG.due.emptyRecheckHours * 3600;
  }
  function saveEmptyPicks() {
    const out = {};
    const fresh = new Set();
    if (state.board) state.board.cards.concat(state.board.hiddenCards).forEach((c) => { if (freshPre(c)) fresh.add(c.pickNo); });
    state.due.forEach((d, no) => { if (d.rows === 0 && !fresh.has(no)) out[no] = d.at; });
    const raw = JSON.stringify(out);
    try { if (gm.set) gm.set(EMPTY_KEY, raw); else localStorage.setItem(EMPTY_KEY, raw); } catch (e) { /* 存不了就算了，只是下次要重查 */ }
  }
  loadEmptyPicks();

  // 查到出库单的拣选单，各应出库日期的张数也记在油猴存储里：一张拣选单只查一次，刷新页面、隔天再开都不重查。
  // 已经不在看板上的拣选单每次刷新都会从 state.due 里清掉，所以这份记录不会越存越多
  const DUE_KEY = 'ttpMergeBoardDue';
  function loadDueStore() {
    let saved = {};
    try { saved = JSON.parse((gm.get ? gm.get(DUE_KEY, '') : localStorage.getItem(DUE_KEY)) || '{}') || {}; } catch (e) { /* 读不到就当没记过 */ }
    Object.keys(saved).forEach((no) => {
      const d = saved[no] || {};
      if (!num(d.at) || !(num(d.rows) > 0) || !Array.isArray(d.days)) return;
      state.due.set(no, {
        days: d.days.filter((x) => x && x.day).map((x) => ({ day: String(x.day), n: num(x.n) })),
        total: num(d.total), cancelled: num(d.cancelled), noDate: num(d.noDate), rows: num(d.rows), at: num(d.at),
      });
    });
  }
  function saveDueStore() {
    const out = {};
    state.due.forEach((d, no) => { if (d.rows > 0) out[no] = d; });
    const raw = JSON.stringify(out);
    try { if (gm.set) gm.set(DUE_KEY, raw); else localStorage.setItem(DUE_KEY, raw); } catch (e) { /* 存不了就算了，只是下次要重查 */ }
  }
  loadDueStore();

  // 查到的出库单另存一份精简的，给一单多复核看板用：同一张一单多拣选单过几个小时到了复核阶段，它要这张单名下的包裹清单，
  // 有这一份就不用再向交易发货单接口查一遍（它通过最底下登记的 members.merge.orders(拣选单号) 来拿）。
  // 一张拣选单一个键（一张单四五百行，全放一个键里每查一张都要整份重写）：
  //   { at: 存的时间, rows: [[包裹号, 出库单状态, 最晚出库时间, 已取消是 1 否则 0], ...] }，这张拣选单名下的行都在，已取消的也在。
  // 另有一个小的索引键记哪些拣选单存过、什么时候存的。存了超过 shareKeepHours 小时的删掉；
  // 不能因为拣选单从合流看板上消失就马上删——它正是这时候到了复核阶段，一单多复核看板才要用。
  // 存不下、读不到都只是没有这一份，不影响别的
  const SHARE_KEY = 'ttpMergeBoardRows:';
  const SHARE_INDEX_KEY = 'ttpMergeBoardRowsIndex';
  const shareRead = (key) => { try { return (gm.get ? gm.get(key, '') : localStorage.getItem(key)) || ''; } catch (e) { return ''; } };
  const shareWrite = (key, raw) => { try { if (gm.set) gm.set(key, raw); else localStorage.setItem(key, raw); return true; } catch (e) { return false; } };
  // 删掉一个键；油猴没给删除函数时把它写成空的
  const shareDrop = (key) => { try { if (gm.del) gm.del(key); else if (gm.set) gm.set(key, ''); else localStorage.removeItem(key); } catch (e) { /* 删不了就算了 */ } };
  function shareIndex() {
    let v = null;
    try { v = JSON.parse(shareRead(SHARE_INDEX_KEY) || '{}'); } catch (e) { /* 读坏了就当没存过 */ }
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  }
  // 存一张拣选单名下的出库单（一张都没有的不存）
  function shareOrders(pickNo, orders) {
    if (!pickNo || !orders || !orders.length) return;
    const at = Date.now();
    const keep = (v) => (v == null ? '' : v);
    // 第四项只看出库单自己的 is_cancel 字段；状态编码算不算已取消，留给用的那一方自己判断
    const rows = orders.map((o) => [keep(o.pkg_no), keep(o.outbound_status), keep(o.latest_ob_time), isCancelled(o, null) ? 1 : 0]);
    const idx = shareIndex();
    idx[pickNo] = at;
    // 先记索引再存行：万一行没存下，索引里多一条不要紧（到期照删）；反过来行存下了、索引没记上，那个键就没人删了
    if (!shareWrite(SHARE_INDEX_KEY, JSON.stringify(idx))) return;
    shareWrite(SHARE_KEY + pickNo, JSON.stringify({ at, rows }));
  }
  // 存了超过 shareKeepHours 小时的删掉，每次整个刷新完做一遍
  function cleanShared() {
    const idx = shareIndex();
    const keepMs = CONFIG.due.shareKeepHours * 3600000;
    let changed = false;
    Object.keys(idx).forEach((no) => {
      if (Date.now() - num(idx[no]) < keepMs) return;
      shareDrop(SHARE_KEY + no);
      delete idx[no];
      changed = true;
    });
    if (changed) shareWrite(SHARE_INDEX_KEY, JSON.stringify(idx));
  }
  // 取回一张拣选单存着的出库单：{ at, list: [{ pkg_no, outbound_status, latest_ob_time, is_cancel }, ...] }；没存过、过期了、读坏了都是 null
  function sharedOrders(pickNo) {
    let v = null;
    try { v = JSON.parse(shareRead(SHARE_KEY + String(pickNo || '')) || 'null'); } catch (e) { /* 读坏了就当没存过 */ }
    if (!v || !num(v.at) || !Array.isArray(v.rows) || !v.rows.length || !v.rows.every(Array.isArray)) return null;
    if (Date.now() - num(v.at) >= CONFIG.due.shareKeepHours * 3600000) return null;
    return { at: num(v.at), list: v.rows.map((r) => ({ pkg_no: r[0], outbound_status: r[1], latest_ob_time: r[2], is_cancel: num(r[3]) === 1 })) };
  }

  // WMS 要求滑块验证时写给人看的话。page：去 WMS 的哪个页面做验证；box：做完后要重新勾的是哪个勾。
  // until：停查到什么时候（毫秒）。只有应出库日期那一项会传：它照公用账本停一段时间、到点自动再试；不传的（合流库位）一直停到人重新勾
  function verifyText(what, detail, page, box, until) {
    if (until && Number.isFinite(until)) {
      return what + '没查：WMS 要求做滑块验证（' + detail + '）。所有看板先停查这一项到 ' + fmtClock(Math.floor(until / 1000), state.data ? state.data.tz : warehouseTz()).slice(0, 5) +
        '，到点自动再试。想马上查，请在 WMS 里打开' + page + '，手动拖完弹出的滑块、等页面正常出数据，再回看板把上面「' + box + '」的勾去掉再勾上，然后点刷新';
    }
    return what + '没查：WMS 要求做滑块验证（' + detail + '）。脚本已经停查这一项，不会自动重试。请在 WMS 里打开' + page +
      '，手动拖完弹出的滑块、等页面正常出数据，再回看板把上面「' + box + '」的勾去掉再勾上，然后点刷新';
  }
  const VERIFY_PAGE = { due: '「交易发货单」页面', rb: '任务明细页面（任务列表里点开任意一条任务）' };

  const tab = el('div', 'tab', '合流看板');
  tab.title = '已创建 ~ 已拣选的普通拣选单：拣选、合流和播种走到哪一步';
  const ov = el('div', 'ov');
  const hd = el('div', 'hd');
  const ttl = el('div', 'ttl', '合流看板');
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
  const sowSel = el('select');
  [['all', '全部播种方式'], ['auto', '只看自动播种'], ['manual', '只看人工播种'], ['none', '只看无需播种']].forEach((o) => {
    const op = el('option', '', o[1]);
    op.value = o[0];
    sowSel.append(op);
  });
  const qInput = el('input');
  qInput.type = 'text';
  qInput.placeholder = '搜 拣选单号 / 容器号 / 合流库位';
  const rbLab = el('label');
  const rbBox = el('input');
  rbBox.type = 'checkbox';
  rbBox.checked = state.prefs.showRb;
  rbLab.append(rbBox, document.createTextNode('查合流库位'));
  rbLab.title = '勾上后每次刷新会多查合流库位：在合流区的拣选单一张一个请求，查到后记住不再查';
  const dueLab = el('label');
  const dueBox = el('input');
  dueBox.type = 'checkbox';
  dueBox.checked = state.prefs.showDue;
  dueLab.append(dueBox, document.createTextNode('查应出库日期'));
  dueLab.title = '勾上后会反查每张拣选单名下的出库单（已取消的不数），按应出库日期数张数：一张拣选单 1～2 个请求，查到后记住不再查；' +
    '想更新某一张，点卡片上「应出库」那一行末尾的「重查」。' +
    '查得太快 WMS 会要求滑块验证，所以是限量慢慢查的（和别的看板、别的标签页合在一起算）：还没轮到的卡片上写着「待查」，急着看就点一下它';
  const shown = el('span', 'hint sp');
  bar.append(chips, sowSel, qInput, shown);
  // 第二行：两个「查不查」的勾，后面是按应出库日期筛选的标签
  const bar2 = el('div', 'bar');
  const dueChips = el('div', 'bar');
  bar2.append(rbLab, dueLab, el('span', 'vsep'), dueChips);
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
  alertReset.title = '改回默认值：拣货 ' + CONFIG.alert.pickUph + '、' + CONFIG.alert.blockHours + ' 小时';
  alertReset.addEventListener('click', () => {
    state.prefs.alert = alertPrefs(null);
    Object.keys(alertBoxes).forEach((k) => { alertBoxes[k].value = String(state.prefs.alert[k]); });
    savePrefs();
    if (state.board) render();
  });
  const alertSum = el('span', 'sp');
  const cfgText = (t) => document.createTextNode(t);
  bar3.append(el('span', 'cl', '异常口径'), cfgText('UPH 异常：拣货每小时低于'),
    numBox('pickUph', '1', '拣货 UPH = 某个容器已拣的件数 ÷ 它的拣选用时（从开始拣选算起）。拣了满 ' + CONFIG.alert.minMinutes + ' 分钟才算，低于这个数就标红、算 UPH 异常'),
    cfgText('件'), el('span', 'vsep'), cfgText('生产异常：停在一个状态超过'),
    numBox('blockHours', '0.5', '卡片停在现在这个状态（卡片上「已 X」那个时间）超过这么多小时，算生产异常。「已拣选」又不用合流的单不算'),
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
    state.board = buildBoard(d.picks, d.tasks, d.rcs.list, Math.floor(Date.now() / 1000), d.tz, state.rb, state.due);
  }

  function taskTip(t, tz) {
    if (!t) return '';
    const parts = [(TASK_NAME[taskKind(t)] || taskKind(t)) + ' · ' + (TASK_STATUS[num(t.status)] || t.status)];
    if (t.operator) parts.push('操作人 ' + t.operator);
    if (num(t.create_time)) parts.push('创建 ' + fmtTime(t.create_time, tz));
    if (num(t.fetch_time)) parts.push('领取 ' + fmtTime(t.fetch_time, tz));
    if (num(t.start_time)) parts.push('开始 ' + fmtTime(t.start_time, tz));
    if (num(t.finish_time)) parts.push('完成 ' + fmtTime(t.finish_time, tz));
    parts.push(t.task_batch_no);
    return parts.join('\n');
  }

  // 卡片上「应出库」那一行：一个日期一个小格，写这一天应出库的有多少单
  function dueEl(c, today) {
    const row = el('div', 'due');
    row.append(el('span', 'lab', '应出库'));
    const d = c.due;
    if (!d) {
      const p = state.prefs.showDue && state.duePause && Date.now() < state.duePause.until ? state.duePause : null;
      const e = (p && p.verify ? p : null) || state.dueErr.get(c.pickNo) || p;
      const x = el('span', 'muted', e ? (e.verify ? '没查（WMS 要求滑块验证）' : '没查到（WMS 报错）') : (state.prefs.showDue ? '待查' : '没查（上面勾「查应出库日期」）'));
      if (e) x.title = e.verify ? verifyText('应出库日期', e.text, VERIFY_PAGE.due, '查应出库日期', e.until) : 'WMS 返回错误：' + e.text;
      else if (state.prefs.showDue) {
        // 还没轮到查的：点一下只查这一张（人点的，不受限量管）
        x.classList.add('go');
        x.title = '这张拣选单的出库单还没查：出库单是限量慢慢查的（查太快 WMS 会要求滑块验证）。急着看就点一下，只查这一张（1～2 个 WMS 请求）';
        x.addEventListener('click', (ev) => { ev.stopPropagation(); recheckDue(c.pickNo); });
      }
      row.append(x);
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
    // 很久以前的老拣选单，按单号反查不到出库单（实测 4 张 1 年内的老单都返回 0 条），不能说成「没有出库单」
    if (!d.total && !d.cancelled) row.append(el('span', 'muted', c.orders ? '没查到出库单（拣选单上写着 ' + c.orders + ' 单）' : '没有出库单'));
    if (d.cancelled) row.append(el('span', 'muted', '另有已取消 ' + d.cancelled + ' 单不计'));
    // 出库单只查一次，之后新取消的不会自己扣掉：点这里只重查这一张
    const again = el('span', 'relook', '重查');
    again.title = '这张拣选单的出库单是 ' + fmtTime(Math.floor(d.at / 1000), state.data ? state.data.tz : '') + ' 查的，查到后不再自动重查。' +
      '点一下只重查这一张（1～2 个 WMS 请求），之后新取消的出库单会从数里扣掉';
    again.addEventListener('click', (ev) => { ev.stopPropagation(); recheckDue(c.pickNo); });
    row.append(again);
    return row;
  }

  // 「UPH 86」这样的小标签，低于设定值的标红。x：{ uph, low }；what：算的是什么，写在悬停提示里
  function uphEl(x, limit, what) {
    const e = el('span', 'uph' + (x.low ? ' low' : ''), 'UPH ' + Math.round(x.uph));
    e.title = what + '，每小时 ' + Math.round(x.uph) + ' 件' + (x.low ? '，低于设定的 ' + limit : '（设定的下限是 ' + limit + '）');
    return e;
  }

  function cardEl(c, tz, q, today) {
    const early = ['waitpick', 'picking'].indexOf(c.status) >= 0;
    const a = alertCfg();
    const fl = cardFlags(c, a);
    const card = el('div', 'pc s-' + c.status + (c.prePick && early ? ' notyet' : '') + (fl.prod || fl.uph ? ' alert' : ''));

    const ph = el('div', 'ph');
    const no = el('div', 'no');
    const cut = Math.max(0, c.pickNo.length - 5);
    no.append(el('span', 'pre', c.pickNo.slice(0, cut)), document.createTextNode(c.pickNo.slice(cut)));
    no.title = c.pickNo;
    ph.append(no);
    // 异常卡片右上角标出异常类型，两种可以同时有
    if (fl.prod) {
      const t = el('span', 'ab t-prod', '生产异常');
      t.title = '停在「' + c.statusText + '」已经 ' + durText(c.waited) + '，超过了设定的 ' + a.blockHours + ' 小时';
      ph.append(t);
    }
    if (fl.uph) {
      const t = el('span', 'ab t-uph', 'UPH 异常');
      t.title = '有容器每小时拣的件数低于设定的 ' + a.pickUph + '，下面标红的就是';
      ph.append(t);
    }
    // 待拣选是三种 WMS 状态合起来的，这里标出这一张在 WMS 里到底是哪一种
    if (c.status === 'waitpick') {
      const sub = el('span', 'sub p' + c.pickStatus, 'WMS：' + c.pickStatusText);
      sub.title = '这张拣选单在 WMS 里的状态是「' + c.pickStatusText + '」。已创建、待拣选、已分配在看板上都算「待拣选」';
      ph.append(sub);
    }
    ph.append(el('span', 'badge', c.statusText));
    card.append(ph);

    const meta = el('div', 'meta');
    meta.append(el('span', 'tag' + (c.sowMode === 'auto' ? ' auto' : ''), SOW_MODE[c.sowMode]));
    if (c.needMerge === false) meta.append(el('span', 'tag', '无需合流'));
    meta.append(el('span', '', c.orders + ' 单 · ' + c.items + ' 件'));
    // 已经开始合流、但 WMS 里拣选单还是「拣选中」的，提醒一下后面还有容器要来；万一 WMS 里还没开始拣、任务却已经往后走了，也写明
    if (c.pickStatus !== PICKED && !early) meta.append(el('span', 'tag', c.prePick ? 'WMS 里还是' + PICK_STATUS[c.pickStatus] : '还在拣选'));
    card.append(meta);

    const line = el('div', 'line');
    if (c.since) {
      line.append(document.createTextNode(c.sinceText + ' ' + fmtTime(c.since, tz) + ' · 已 '));
      line.append(el('span', fl.prod ? 'red' : 'wt', durText(c.waited)));
    } else {
      line.append(el('span', 'muted', c.sinceText + '时间未知'));
    }
    card.append(line);
    card.append(dueEl(c, today));

    if (c.rbTask || c.rb) {
      const rb = el('div', 'line rb');
      rb.append(document.createTextNode('合流库位 '));
      if (c.rb) rb.append(el('b', '', c.rb));
      else {
        const e = state.rbErr.get(c.pickNo);
        const x = el('span', 'muted', !state.prefs.showRb ? '没查（上面勾「查合流库位」）' : (e ? '没查到（WMS 报错）' : (c.rbChecked ? '没查到' : '待查')));
        if (e) x.title = 'WMS 返回错误：' + e.text;
        rb.append(x);
      }
      card.append(rb);
    }

    const prog = el('div', 'prog');
    const part = (name, s) => {
      const x = el('span', '', name + ' ');
      x.append(el('b', '', s.done + ' / ' + s.total));
      prog.append(x);
    };
    if (c.mergeIn.total) part('合流移入', c.mergeIn);
    if (c.mergeOut.total) part('合流移出', c.mergeOut);
    if (c.sorting.total) part('播种任务', c.sorting);
    if (c.rcs) {
      const x = el('span', '', 'RCS ' + c.rcs.stateText + ' ');
      if (c.rcs.expect) x.append(el('b', '', c.rcs.actual + ' / ' + c.rcs.expect + ' 单'));
      prog.append(x);
    }
    if (prog.childNodes.length) card.append(prog);

    const cl = el('div', 'cl');
    cl.append(el('span', 'lab', !c.containers.length ? '还没有拣选容器' :
      '拣选容器 ' + c.containers.length + ' 个' + (c.pickTasks ? ' · 拣选员 · 已拣 / 应拣 · 拣选用时 · UPH（满 ' + CONFIG.alert.minMinutes + ' 分钟才算）' : '')));
    c.containers.forEach((b) => {
      const row = el('div', 'cc b-' + b.state);
      const who = el('span', 'cp');
      const qty = el('span', 'cq');
      const tm = el('span', 'ct');
      const k = b.pick;
      if (k) {
        who.textContent = k.picker;
        if (k.picker) who.title = '拣选员 ' + k.picker;
        qty.append(el('b', '', String(k.picked)), document.createTextNode(' / ' + k.expect + ' 件'));
        if (k.state === 'wait') { tm.textContent = '待领取'; tm.classList.add('none'); }
        else if (k.state === 'claimed') {
          tm.classList.add('claimed');
          tm.append(document.createTextNode('已领取未开始'));
          if (k.fetched) tm.append(document.createTextNode(' '), el('b', '', durText(k.waitSec)));
          tm.title = '任务有人领了，还没开始拣' + (k.fetched ? '：' + fmtTime(k.fetched, tz) + ' 领取，到现在 ' + durText(k.waitSec) + ' 还没开始' : '（任务上没有领取时间）') +
            '。拣选用时要等开始拣选之后才算';
        }
        else if (!k.from) { tm.textContent = '用时未知'; tm.classList.add('none'); tm.title = '任务上没有开始拣选的时间'; }
        else {
          const got = k.fetched ? '（' + fmtTime(k.fetched, tz) + ' 领取）' : '';
          tm.textContent = durText(k.sec);
          if (k.state === 'doing') { tm.classList.add('doing'); tm.title = '还在拣：现在 − 开始拣选的时间，' + fmtTime(k.from, tz) + ' 开始拣选' + got; }
          else { tm.classList.add('done'); tm.title = '已拣完：' + fmtTime(k.from, tz) + ' 开始拣选 → ' + fmtTime(k.to, tz) + ' 完成' + got; }
        }
      }
      const bu = fl.boxes.get(b.code);
      row.append(el('span', 'cn', b.code), who, qty, tm,
        bu ? uphEl(bu, a.pickUph, '容器 ' + b.code + ' 拣了 ' + durText(k.sec) + '，已拣 ' + k.picked + ' 件') : el('span', 'uph', ''),
        el('i', '', b.stateText || ''));
      if (q && b.code.toLowerCase().indexOf(q) >= 0) row.classList.add('hit');
      row.title = [k && taskTip(k.task, tz), taskTip(b.task, tz)].filter(Boolean).join('\n\n') || b.stateText || b.code;
      cl.append(row);
    });
    if (c.pickIdle.n) cl.append(el('span', 'idle', (c.containers.length ? '另有 ' + c.pickIdle.n + ' 条拣选任务' : '拣选任务 ' + c.pickIdle.n + ' 条，') +
      '还没人领取（应拣 ' + c.pickIdle.expect + ' 件）'));
    card.append(cl);
    return card;
  }

  function renderChips() {
    const b = state.board;
    chips.textContent = '';
    if (!b) return;
    const all = el('span', 'chip' + (state.filter.status.size ? '' : ' on'), '全部 ');
    all.append(el('span', 'n', String(b.total)));
    all.addEventListener('click', () => { state.filter.status.clear(); render(); });
    chips.append(all);
    STATUS.forEach((s) => {
      const chip = el('span', 'chip s-' + s.key + (state.filter.status.has(s.key) ? ' on' : '') + (b.counts[s.key] ? '' : ' zero'));
      chip.append(el('span', 'dot'), document.createTextNode(s.text + ' '), el('span', 'n', String(b.counts[s.key])));
      chip.title = s.desc + (s.key === 'waitpick' && b.preCounts.length ? '。现在：' + preText(b.preCounts) : '') + '（可以多选）';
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
    shown.textContent = (list.length === b.total ? '共 ' + b.total + ' 张拣选单' : '显示 ' + list.length + ' / ' + b.total + ' 张') +
      (b.hiddenCards.length ? '，另 ' + b.hiddenCards.length + ' 张无出库单未显示' : '');
    shown.title = b.hiddenCards.length ? '没有对应出库单的拣选单：' + b.hiddenCards.map((c) => c.pickNo).join('、') : '';
    if (!list.length) {
      content.append(el('div', 'empty', b.total ? '没有符合筛选条件的拣选单' : '现在没有已创建 ~ 已拣选的普通拣选单'));
      return;
    }
    STATUS.forEach((s) => {
      const cards = list.filter((c) => c.status === s.key);
      if (!cards.length) return;
      const sec = el('div', 'sec s-' + s.key);
      const sh = el('div', 'sh');
      const desc = el('span', 'd', s.desc);
      // 待拣选：这一组里已创建 / 待拣选 / 已分配各几张
      if (s.key === 'waitpick') desc.append(document.createTextNode('　'), el('b', '', preText(preBreakdown(cards))));
      sh.append(el('span', 'dot'), document.createTextNode(s.text + ' '), el('span', 'cnt', cards.length + ' 张'), desc);
      const grid = el('div', 'grid');
      cards.forEach((c) => grid.append(cardEl(c, d.tz, q, today)));
      sec.append(sh, grid);
      content.append(sec);
    });
  }

  function errorText(err) {
    const code = err && err.code;
    if (code === 'NO_WAREHOUSE') return '没有读到当前仓库，请先在 WMS 里选好仓库再点「刷新」。';
    if (code === 'HTTP' || code === 'PARSE') return '请求失败（' + code + ' ' + (err.detail || '') + '），登录可能已失效，请重新登录 WMS 后刷新页面。';
    if (code === 'API' && err.verify) {
      return 'WMS 要求做滑块验证（' + err.detail + '），脚本不会自动重试，自动刷新也先停了。' +
        '请在 WMS 里手动打开用到这一步的页面（比如「拣选单」列表），拖完弹出的滑块、等页面正常出数据，再回来点「刷新」。';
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
  const AUTO_KEY = 'ttpMergeBoardAutoAt';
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

  // 一次刷新：先出卡片，再补合流库位（查到一张更新一张）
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
      // 已经不在看板上的拣选单，合流库位和应出库日期不用再记着
      const alive = new Set(data.picks.map((p) => p.pick_order_no));
      [state.rb, state.due, state.rbErr, state.dueErr].forEach((m) => Array.from(m.keys()).forEach((no) => { if (!alive.has(no)) m.delete(no); }));
      const errTtl = CONFIG.errorRetryMinutes * 60000;
      const erredLately = (m, no) => { const e = m.get(no); return !!e && Date.now() - e.at < errTtl; };
      const paused = (key) => { const p = state[key]; if (p && Date.now() >= p.until) state[key] = null; return state[key]; };
      const pause = (key, text) => { state[key] = { until: Date.now() + CONFIG.pauseMinutes * 60000, text }; };
      // WMS 要求滑块验证：合流库位那一项一直停到人把对应的勾去掉再勾上，不按时间自动恢复；
      // 应出库日期那一项照公用账本停一段时间（所有看板、所有标签页一起），到点自动再试
      const pauseVerify = (key, text) => { state[key] = { until: key === 'duePause' ? dueHoldUntil() : Infinity, text, verify: true }; };
      // WMS 对某一张拣选单报错（接口有返回、只是返回的是错误）时记下来接着查别的；登录失效、断网这类照旧整个停下
      const noteFail = (m, list, err) => {
        if (!err || err.code !== 'API') throw err;
        state.lastError = { at: Date.now(), step: run.step, path: err.path, code: err.apiCode, text: err.detail, raw: err.raw, picks: list.map((c) => c.pickNo) };
        list.forEach((c) => m.set(c.pickNo, { at: Date.now(), text: err.detail }));
      };
      rebuild();
      render();
      loaded = true;

      let rbDone = 0;
      let rbLeft = 0;
      const rbFail = { picks: [], text: '', streak: 0, skipped: 0 };
      if (state.prefs.showRb && !paused('rbPause')) {
        const want = state.board.cards.filter((c) => c.rbTask && !c.rbChecked && !erredLately(state.rbErr, c.pickNo));
        const todo = want.slice(0, CONFIG.mergeLoc.maxCalls);
        rbLeft = want.length - todo.length;
        for (let i = 0; i < todo.length; i++) {
          progress('合流库位 ' + (i + 1) + ' / ' + todo.length);
          try {
            const res = await call(CONFIG.mergeLoc.apiPath, { task_batch_no: todo[i].rbTask, pagination: { page: 1, size: 10 } });
            state.rb.set(todo[i].pickNo, { loc: rbOf(res.task_list || [], todo[i].rbTaskRef), task: todo[i].rbTask });
            state.rbErr.delete(todo[i].pickNo);
            rbFail.streak = 0;
            rbDone++;
          } catch (err) {
            noteFail(state.rbErr, [todo[i]], err);
            rbFail.picks.push(todo[i].pickNo);
            rbFail.text = err.detail;
            if (err.verify) { rbFail.verify = true; rbFail.skipped = todo.length - i - 1; pauseVerify('rbPause', err.detail); rebuild(); render(); break; }
            if (++rbFail.streak >= CONFIG.failStreak) { rbFail.skipped = todo.length - i - 1; pause('rbPause', err.detail); rebuild(); render(); break; }
          }
          rebuild();
          render();
        }
      }

      // 各应出库日期的出库单数：按拣选单反查出库单。查过的在一段时间内不重查，所以只有第一次刷新慢
      let dueDone = 0;
      let dueCalls = 0;
      let dueLeft = 0;
      let duePartial = 0;
      let dueGate = null; // 公用账本不让接着查了：{ left: 还剩几张没查, why: 'hold' / 'budget', until: 到什么时候 }
      const dueFail = { picks: [], text: '', streak: 0, skipped: 0 };
      // 这个标签页之前被要求滑块验证、还停着：别的标签页 / 别的看板上有人做完验证、把账本上的停查解除了，这里也跟着解除。
      // 账本上一笔都没有（多半是存不了）时不跟，照自己记的时间停
      if (state.duePause && state.duePause.verify) {
        const g = gate.read();
        if (g.log.length && !(g.hold > Date.now())) { state.duePause = null; state.dueErr.clear(); }
      }
      if (state.prefs.showDue && !paused('duePause')) {
        const freshTtl = CONFIG.due.freshEmptyRecheckMinutes * 60000;
        const emptyTtl = CONFIG.due.emptyRecheckHours * 3600000;
        // 没有出库单的拣选单隔很久才重查一次。先查拣得早的：没有出库单的多半是老单，早点查到它们就早点从看板上消失
        // 已经开始拣的先查，还没开始拣的排后面（按创建时间，早建的先查）
        const when = (c) => (c.prePick ? c.created : (c.pickEnd || c.pickStart)) || Infinity;
        const want = state.board.cards.concat(state.board.hiddenCards)
          .filter((c) => !erredLately(state.dueErr, c.pickNo))
          .filter((c) => {
            const d = state.due.get(c.pickNo);
            if (!d) return true;
            if (d.rows > 0) return false; // 查到过出库单的不再自动重查，要更新点卡片上的「重查」
            return Date.now() - d.at >= (freshPre(c) ? freshTtl : emptyTtl);
          })
          .sort((a, b) => (a.prePick ? 1 : 0) - (b.prePick ? 1 : 0) || (when(a) === when(b) ? 0 : when(a) - when(b)));
        const codes = cancelStatusCodes();
        const step = Math.max(1, CONFIG.due.batchPicks);
        const fetchDue = dueFetcher(call, false);
        for (let i = 0; i < want.length; i += step) {
          const chunk = want.slice(i, i + step);
          // 每一批之前先看公用账本：被拦过还在停着，或者这一阵（所有看板、所有标签页加起来）查得够多了，就到这儿，剩下的留到以后的刷新
          const room = gate.room();
          if (!room.ok) { dueGate = { left: want.length - i, why: room.why, until: room.until }; break; }
          const need = Math.max(1, Math.ceil(chunk.reduce((s, c) => s + c.orders, 0) / CONFIG.due.pageSize));
          if (dueCalls + need > CONFIG.due.maxCalls) { dueLeft = want.length - i; break; }
          progress('应出库日期 ' + (i + 1) + ' / ' + want.length + ' 张拣选单');
          let res;
          try {
            res = await collectDue(fetchDue, chunk.map((c) => c.pickNo));
          } catch (err) {
            noteFail(state.dueErr, chunk, err);
            dueCalls++;
            chunk.forEach((c) => dueFail.picks.push(c.pickNo));
            dueFail.text = err.detail;
            if (err.verify) { dueFail.verify = true; dueFail.skipped = want.length - i - chunk.length; pauseVerify('duePause', err.detail); rebuild(); render(); break; }
            rebuild();
            render();
            if (++dueFail.streak >= CONFIG.failStreak) { dueFail.skipped = want.length - i - chunk.length; pause('duePause', err.detail); break; }
            continue;
          }
          dueFail.streak = 0;
          chunk.forEach((c) => state.dueErr.delete(c.pickNo));
          dueCalls += res.calls;
          if (!res.complete) duePartial += chunk.length;
          chunk.forEach((c) => {
            state.due.set(c.pickNo, Object.assign(dueSummary(res.by.get(c.pickNo) || [], data.tz, codes), { at: Date.now() }));
            // 拉全了的另存一份精简的给一单多复核看板用；没拉全的不存，免得它拿着一份缺行的清单
            if (res.complete) shareOrders(c.pickNo, res.by.get(c.pickNo));
            dueDone++;
          });
          rebuild();
          render();
        }
        saveEmptyPicks();
        saveDueStore();
      }

      const b = state.board;
      const extra = [];
      if (rbDone) extra.push(rbDone + ' 个查合流库位');
      if (dueCalls) extra.push(dueCalls + ' 个查 ' + (dueDone + dueFail.picks.length) + ' 张拣选单的应出库日期');
      const preN = b.counts.waitpick;
      let msg = '刷新完成（' + fmtClock(data.asOf, data.tz) + '）：已创建 ~ 已拣选的普通拣选单 ' + b.total + ' 张（其中待拣选 ' + preN + ' 张' + (b.preCounts.length ? '：' + preText(b.preCounts) : '') + '），拣选、合流和播种任务 ' + data.tasks.length +
        ' 条，发了 ' + run.calls + ' 个 WMS 请求' + (extra.length ? '（其中 ' + extra.join('、') + '）' : '') + '。';
      if (b.hiddenCards.length) msg += '另有 ' + b.hiddenCards.length + ' 张拣选单没有对应的出库单，没有显示。';
      const notes = [];
      // 哪几张报了错、WMS 怎么说的、剩下的还查没查
      const failNote = (what, f) => {
        if (!f.picks.length || f.verify) return; // 要求滑块验证的在下面 pauseNote 里说
        const hidden = new Set(b.hiddenCards.map((c) => c.pickNo));
        const names = f.picks.slice(0, 3).map((no) => no + (hidden.has(no) ? '（没有出库单、没显示的老单）' : '')).join('、') + (f.picks.length > 3 ? ' 等' : '');
        notes.push('有 ' + f.picks.length + ' 张拣选单的' + what + '没查到，WMS 返回错误：' + f.text + '（' + names + '）' +
          (f.streak >= CONFIG.failStreak ? '，连着 ' + CONFIG.failStreak + ' 张都报错' + (f.skipped > 0 ? '，剩下 ' + f.skipped + ' 张这次没再查' : '') :
            '，其余的照常查了；' + CONFIG.errorRetryMinutes + ' 分钟后再刷新会重查'));
      };
      // 接口连着报错后这一项先停一阵：写明停到几点、怎么马上重试
      const pauseNote = (what, key, box, page, f) => {
        const p = state[key];
        if (!p || !state.prefs[box === '查合流库位' ? 'showRb' : 'showDue']) return;
        if (p.verify) {
          notes.push(verifyText(what, p.text, page, box, p.until) + (f.skipped > 0 ? '（这次还有 ' + f.skipped + ' 张没查）' : '') + '；卡片其余内容不受影响');
          return;
        }
        notes.push(what + '这个接口现在不通（WMS 返回错误：' + p.text + '），先停查到 ' + fmtClock(Math.floor(p.until / 1000), data.tz).slice(0, 5) +
          '，这期间刷新不再查它，卡片其余内容不受影响；想马上重试，把上面「' + box + '」的勾去掉再勾上，然后点刷新');
      };
      failNote('合流库位', rbFail);
      pauseNote('合流库位', 'rbPause', '查合流库位', VERIFY_PAGE.rb, rbFail);
      failNote('应出库日期', dueFail);
      pauseNote('应出库日期', 'duePause', '查应出库日期', VERIFY_PAGE.due, dueFail);
      // 公用账本不让接着查：别的看板 / 别的标签页被拦过大家一起停着，或者这一阵查得够多了
      if (dueGate) {
        const t = fmtClock(Math.floor(dueGate.until / 1000), data.tz).slice(0, 5);
        notes.push(dueGate.why === 'hold' ?
          '交易发货单这个接口之前被 WMS 要求过滑块验证，所有看板先停查到 ' + t + '，到点自动再试（还有 ' + dueGate.left + ' 张拣选单的应出库日期没查）；' +
            '做完验证想马上查，把上面「查应出库日期」的勾去掉再勾上，再点刷新' :
          '这一阵出库单查得够多了，还有 ' + dueGate.left + ' 张拣选单的应出库日期留到 ' + t + ' 以后再查（查太快 WMS 会要求滑块验证）；' +
            '急着看哪一张，点它卡片上的「待查」');
      }
      if (dueLeft > 0) notes.push('还有 ' + dueLeft + ' 张拣选单的应出库日期没查（一次最多 ' + CONFIG.due.maxCalls + ' 个请求），下次刷新接着查');
      if (duePartial > 0) notes.push('有 ' + duePartial + ' 张拣选单的出库单没拉全，应出库日期的张数可能偏少');
      if (!data.rcs.ok) notes.push('RCS 没查到（' + data.rcs.reason + '），自动播种的拣选单看不出是不是正在播种');
      if (!data.pickTasks.ok) notes.push('拣选任务没查到（' + data.pickTasks.reason + '），容器上没有已拣件数和拣选用时');
      if (data.pickTruncated) notes.push('拣选单太多，只拉了前 ' + (CONFIG.pick.maxPages * CONFIG.pick.pageSize) + ' 张');
      if (data.taskMissing > 0) notes.push('任务列表可能漏了 ' + data.taskMissing + ' 条，个别卡片的进度可能偏旧');
      if (rbLeft > 0) notes.push('还有 ' + rbLeft + ' 张拣选单的合流库位没查（一次最多 ' + CONFIG.mergeLoc.maxCalls + ' 张），下次刷新接着查');
      if (notes.length) msg += '\n注意：' + notes.join('；') + '。';
      const runKind = notes.length ? 'warn' : 'ok';
      setStatus(runKind, msg);
      watch.last = { at: Date.now(), kind: runKind, calls: run.calls, text: msg.split('\n')[0], verify: false, login: false };
    } catch (err) {
      const cancelled = err && err.code === 'CANCELLED';
      if (err && err.code === 'API') state.lastError = { at: Date.now(), step: run.step, path: err.path, code: err.apiCode, text: err.detail, raw: err.raw, picks: [] };
      // 拣选单 / 任务列表本身被要求滑块验证：自动刷新先停，免得隔几分钟又去撞一次
      if (err && err.verify) state.autoHold = true;
      setStatus(cancelled ? 'idle' : 'err', errorText(err) + (!cancelled && run.step ? '\n出错的那一步：' + run.step + '（已发 ' + run.calls + ' 个请求）' : '') +
        (loaded ? '\n卡片已经是这一次的结果，只是合流库位 / 应出库日期没查完，再点「刷新」会接着查。' : (state.board ? '\n下面仍是上一次的结果。' : '')));
      watch.last = { at: Date.now(), kind: cancelled ? 'stop' : 'err', calls: run.calls, text: errorText(err), verify: !!(err && err.verify),
        login: !!err && (err.code === 'HTTP' || err.code === 'PARSE') };
    } finally {
      saveDueStore(); // 中途出错也把已经查到的记下来，下次不用重查
      cleanShared(); // 给一单多复核看板留的那份出库单：存得太久的删掉
      state.run = null;
      setRunning(false);
      state.autoOwn = Date.now(); // 下一次自动刷新从这一次刷完算起（没刷成、被停掉的也算试过一次）
      scheduleAuto();
      if (state.board) render();
    }
  }

  // 卡片上的「重查」和「待查」：只查这一张拣选单名下的出库单，不整个刷新。
  // 这是人点的：不看公用账本还有没有余量，照查（请求照样记在账本上）；查成了说明接口是通的，账本上停着的也解除
  async function recheckDue(pickNo) {
    if (state.run || !state.data) return; // 正在刷新时不插队
    const run = { cancelled: false, calls: 0, step: '重查 ' + pickNo + ' 的应出库日期' };
    state.run = run;
    setRunning(true);
    if (state.autoTimer) { clearTimeout(state.autoTimer); state.autoTimer = null; state.nextAuto = 0; }
    setStatus('loading', '查询中：' + run.step + '…');
    try {
      const call = caller(run);
      const res = await collectDue(dueFetcher(call, true), [pickNo]);
      state.due.set(pickNo, Object.assign(dueSummary(res.by.get(pickNo) || [], state.data.tz, cancelStatusCodes()), { at: Date.now() }));
      // 给一单多复核看板留的那一份也跟着更新（没拉全的不存）
      if (res.complete) shareOrders(pickNo, res.by.get(pickNo));
      state.dueErr.delete(pickNo);
      // 这个接口能查了：之前因为滑块验证 / 连着报错停下的，顺便解除
      state.duePause = null;
      saveEmptyPicks();
      rebuild();
      setStatus('ok', '已重查 ' + pickNo + ' 的应出库日期（发了 ' + run.calls + ' 个 WMS 请求）' + (res.complete ? '' : '，出库单没拉全，张数可能偏少') + '。');
    } catch (err) {
      const cancelled = err && err.code === 'CANCELLED';
      if (err && err.code === 'API') {
        state.lastError = { at: Date.now(), step: run.step, path: err.path, code: err.apiCode, text: err.detail, raw: err.raw, picks: [pickNo] };
        if (err.verify) state.duePause = { until: dueHoldUntil(), text: err.detail, verify: true };
      }
      setStatus(cancelled ? 'idle' : 'err', err && err.verify ? verifyText('应出库日期', err.detail, VERIFY_PAGE.due, '查应出库日期', state.duePause.until) + '。' :
        errorText(err) + (cancelled ? '' : '\n出错的那一步：' + run.step + '。卡片上仍是上一次查到的数。'));
    } finally {
      saveDueStore();
      state.run = null;
      setRunning(false);
      scheduleAuto();
      if (state.board) render();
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
  sowSel.addEventListener('change', () => { state.filter.sow = sowSel.value; render(); });
  qInput.addEventListener('input', () => { state.filter.q = qInput.value; render(); });
  rbBox.addEventListener('change', () => { state.prefs.showRb = rbBox.checked; state.rbPause = null; state.rbErr.clear(); savePrefs(); if (state.board) render(); });
  // 勾去掉再勾上 = 人做完滑块验证了：公用账本上停着的也解除（所有看板、所有标签页都不用再等）
  dueBox.addEventListener('change', () => { state.prefs.showDue = dueBox.checked; state.duePause = null; state.dueErr.clear(); if (dueBox.checked) gate.clear(); savePrefs(); if (state.board) render(); });
  setRunning(false);

  // 不发请求，每分钟按当前时间重算一次「已等多久」
  setInterval(() => {
    if (ov.classList.contains('on') && state.data && !state.run) { rebuild(); render(); }
  }, 60000);

  // 主要给调试和模拟页用
  PAGE.__ttpMergeBoard = {
    open, close, refresh: start,
    getBoard: () => state.board,
    getData: () => state.data,
    getLastError: () => state.lastError, // 最近一次 WMS 报错：哪一步、哪个接口、编码、原话和原始返回
    setFilter: (f) => {
      Object.assign(state.filter, f || {});
      if (f && f.status) state.filter.status = new Set(f.status);
      state.filter.due = new Set((f && f.due) || state.filter.due || []);
      if (state.board) render();
    },
    config: CONFIG,
  };

  // 登记到页面上，给定时播报用：它每隔一段时间在这个页面里执行一段读卡片的脚本，挨个叫各看板刷新、读出异常卡片，再发到钉钉群。
  // 没有定时播报时，这只是往页面上多挂了一个没人用的对象
  const boardReg = PAGE.__ttpBoards || (PAGE.__ttpBoards = { v: 1, members: {} });
  if (!boardReg.members) boardReg.members = {};
  boardReg.members.merge = {
    id: 'merge', name: '合流看板',
    info: () => {
      // 现在有没有哪一步被 WMS 要求滑块验证：拣选单 / 任务列表（整个刷新停了），或合流库位、应出库日期那两项
      const rb = state.rbPause;
      const due = state.duePause;
      const verify = state.autoHold ? ((watch.last && watch.last.verify && watch.last.text) || 'WMS 要求做滑块验证')
        : (rb && rb.verify ? '查合流库位被 WMS 要求做滑块验证（' + rb.text + '）'
          : (due && due.verify ? '查应出库日期被 WMS 要求做滑块验证（' + due.text + '）' : ''));
      // lookup：反查出库单那一项。left = 还有几张卡片等着反查结果才能判断异常（合流看板的异常卡片不靠应出库日期，固定是 0）；
      // hold = 公用账本上所有看板一起停查到什么时候（毫秒），没在停就是 0
      const held = gate.read().hold;
      return { open: ov.classList.contains('on'), running: !!state.run, dataAt: state.data ? state.data.asOf * 1000 : 0, tz: state.data ? state.data.tz : '', wh: state.data ? state.data.warehouse || '' : '', verify, last: watch.last,
        lookup: { left: 0, hold: held > Date.now() ? held : 0 } };
    },
    // 给一单多复核看板用：这张拣选单名下的出库单（合流看板查应出库日期时留下的那一份）。
    // 返回 { at: 存的时间, list: [{ pkg_no, outbound_status, latest_ob_time, is_cancel }, ...] }；没存过、过期了、读坏了都返回 null
    orders: (pickNo) => sharedOrders(pickNo),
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
