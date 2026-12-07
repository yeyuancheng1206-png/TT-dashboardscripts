// ==UserScript==
// @name         TTP WMS 一周积压明细
// @namespace    yqn.ttp.backlog
// @version      1.7.1
// @description  在 TikTok WMS 页面内点一下，先列出过去一周还没出库的出库单挂在哪些拣选单上、拣选类型、各应出库日期积压多少单，并从 RCS 标出正在播种的拣选单；再勾选拣选单深度查询任务进度和合流库位
// @homepageURL  https://github.com/yeyuancheng1206-png/TT-dashboardscripts
// @updateURL    https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-backlog.user.js
// @downloadURL  https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-backlog.user.js
// @match        https://wms-ttp.tiktokw.us/*
// @match        http://10.32.105.230/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        unsafeWindow
// @connect      10.32.105.230
// @sandbox      raw
// @noframes
// ==/UserScript==

(function () {
  'use strict';
  const IN_PAGE = typeof window !== 'undefined' && typeof document !== 'undefined';
  // 为了能跨域查 RCS，脚本申请了油猴的权限；这种情况下脚本里的 window 可能是油猴包过一层的，
  // 页面真正的 window 是 unsafeWindow。WMS 的签名组件挂在页面自己的 XMLHttpRequest 上，所以取数必须用 PAGE 上的那个
  const PAGE = IN_PAGE ? ((typeof unsafeWindow !== 'undefined' && unsafeWindow) || window) : null;
  if (IN_PAGE && PAGE.__ttpBacklog) return;
  // 油猴提供的三个函数。不是通过油猴运行时（本地模拟页、直接注入页面）它们不存在，这时查不了 RCS，其余功能照常
  const gm = {
    xhr: typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : null,
    get: typeof GM_getValue === 'function' ? GM_getValue : null,
    set: typeof GM_setValue === 'function' ? GM_setValue : null,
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
    outbound: {
      apiPath: '/api/v1/supply_chain_wms/pc/outbound/list_consignment_outbound_order',
      // 还没出库的出库单状态，与「交易发货单」页面筛选的一致
      status: [100, 105, 200, 250, 275, 285, 300, 301, 302],
      lookbackDays: 7, // 最晚出库时间：7 天前 0 点 ~ 昨天 23:59:59（仓库时区）
      pageSize: 500, // 这个接口每页最多 500，传更大也只回 500（2026-12-02 实测）
      // 接口只能翻到第 1 万条，再往后报 InnerError。一段最多翻这么多页（18 × 500 = 9000 条），
      // 没翻完就按创建时间接着查下一段
      segmentPages: 18,
    },
    pick: {
      apiPath: '/api/v1/supply_chain_wms/pc/outbound/list_pick_order_request',
      batchSize: 50, // 一次查多少个拣选单号
      // 拣选单列表页的筛选条件，只用来在表里标「拣选环节」，不影响查哪些单
      pickingStageStatus: [300, 303, 350, 301, 302],
    },
    task: {
      apiPath: '/api/v1/supply_chain_wms/pc/base/task/list_task_batch',
      batchSize: 50,
      pageSize: 100, // 这个接口每页最多 100，传更大只回 10 条
      lookbackDays: 7, // 任务创建时间：7 天前 0 点 ~ 今天 23:59:59，与任务中心页面默认一致
      maxRepairCalls: 12, // 每批补漏最多再查几次
    },
    merge: {
      // 任务详情页的「任务明细」接口，一次只能查一个任务批次号；合流任务的 RB 合流库位只有这里有
      apiPath: '/api/v1/supply_chain_wms/pc/base/task/list_task',
      maxCalls: 80, // 一次查询最多查多少个容器的合流库位（一个容器一个请求）
    },
    gapMs: 800, // 两次请求之间的间隔
    maxCalls: 200, // 一次查询最多发多少个请求，超过就停
    timeoutMs: 60000,
    staleHours: 12, // 最后更新距现在超过这么久，表里标红
    bizType: 'FBT',
    fallbackCountry: 'US',
    fallbackTimeZone: 'America/New_York',
  };

  // ---------- 字典 ----------

  const OB_STATUS = { 100: '已创建', 105: '分配中', 200: '已分配', 250: '预处理完成', 275: '汇总中', 300: '待拣选', 301: '拣选中', 302: '已拣选' };
  const PICK_STATUS = { 300: '已创建', 303: '待拣选', 350: '已分配', 301: '拣选中', 302: '已拣选', 600: '拣选取消', 651: '预复核', 652: '预复核', 658: '预复核', 701: '复核中', 702: '复核完成' };
  // 2 在拣选单列表页叫「无需播种」，它的拣选任务子类型是「边拣边分」
  const PICKING_MODE = { 1: '先拣后分+人工播种', 2: '无需播种（边拣边分）', 3: '先拣后分+自动播种' };
  // 拣选单类型，取自拣选单列表页「拣选单类型」下拉框
  const PICK_TYPE = { 1: '普通拣选单', 3: '退仓出库拣选单', 4: '补拣拣选单', 5: '加工拣选单', 7: '报废拣选单', 9: '补拣单(新)', 10: '转移拣货单' };
  const NORMAL_PICK_TYPE = 1;
  const TASK_STATUS = { 100: '已创建', 200: '待领取', 250: '已领取', 300: '处理中', 500: '已完成', 510: '异常完成' };
  const TASK_TYPE = { pick: '出库拣选', sorting: '播种', review: '出库复核', outbound_weight: '出库称重', outbound_merge: '合流' };
  const TASK_SUB = { pick_before_sorting: '先拣后分', pick_and_sorting: '边拣边分', merge_in: '合流移入', merge_out: '合流移出' };
  const TASK_DONE = [500, 510];
  // 作业流程的先后：拣完 → 合流移入 → 合流移出 → 播种 → 复核 → 称重
  const STAGE_ORDER = ['出库拣选', '合流移入', '合流移出', '播种', '出库复核', '出库称重'];
  // RCS 波次（集合单）状态，取自 RCS 页面自己的字典
  const RCS_STATE = { 10: '待执行', 20: '执行中', 30: '机分完成', 40: '波次完成', 42: '强制完成', 60: '暂停', 80: '挂起', 90: '取消' };
  const SOWING = '播种中'; // RCS 里正在执行的拣选单，拣选单状态显示成这个
  // RCS 的列表里播完的波次会直接消失，「播种完成」只能看深度查询回来的任务：播种任务全部完成、前面几步也没有没做完的
  const SOW_DONE = '播种完成';
  const SOW_STAGES = ['出库拣选', '合流移入', '合流移出', '播种'];
  const PICK_STATUS_ORDER = ['已创建', '待拣选', '已分配', '拣选中', '已拣选', '播种中', '播种完成', '预复核', '复核中', '复核完成', '（还没有拣选单）'];
  const STALE_BUCKETS = ['1 小时内', '1~4 小时', '4~12 小时', '12~24 小时', '超过 24 小时', '没有任务'];
  const NO_PICK = '（还没有拣选单）';

  // ---------- 纯计算（不碰页面，Node 下可单独测） ----------

  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  const label = (dict, v) => (dict[num(v)] != null ? dict[num(v)] : (v == null ? '' : String(v)));

  const tzFormatters = {};

  function tzParts(tz, sec) {
    // 一次汇总要换算几千个时间，格式化器按时区只建一次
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

  function queryWindows(tz, nowSec) {
    const today = dayStart(tz, nowSec, 0);
    return {
      outbound: { start_time: dayStart(tz, nowSec, CONFIG.outbound.lookbackDays), end_time: today - 1 },
      task: { start_time: dayStart(tz, nowSec, CONFIG.task.lookbackDays), end_time: dayStart(tz, nowSec, -1) - 1 },
    };
  }

  function fmtTime(sec, tz) {
    if (!num(sec)) return '';
    const p = tzParts(tz, num(sec));
    const two = (n) => String(n).padStart(2, '0');
    return two(p.mo) + '-' + two(p.d) + ' ' + two(p.h) + ':' + two(p.mi);
  }

  // 仓库时区的日历日，带年份，跨年也能正确排序；显示时去掉年份
  function dayKey(sec, tz) {
    if (!num(sec)) return '';
    const p = tzParts(tz, num(sec));
    const two = (n) => String(n).padStart(2, '0');
    return p.y + '-' + two(p.mo) + '-' + two(p.d);
  }

  function taskName(t) {
    if (t.task_type === 'outbound_merge') return TASK_SUB[t.task_sub_type] || t.task_sub_type || '合流';
    return TASK_TYPE[t.task_type] || t.task_type || '';
  }

  // 任务列表没有单独的更新时间，取 创建/领取/开始/完成 里最晚的一个当「最后变动」
  function lastTouch(t) {
    let ts = 0;
    let act = '';
    [['create_time', '创建'], ['fetch_time', '领取'], ['start_time', '开始'], ['finish_time', '完成']].forEach((f) => {
      const n = num(t[f[0]]);
      if (n && n >= ts) { ts = n; act = f[1]; }
    });
    return { ts, act };
  }

  // 按最后变动时间倒序。上一步完成和下一步创建常在同一秒：这时未完成的排前面，
  // 再不行流程靠后的排前面，这样「最后更新的任务」指向单子现在停在哪一步
  function taskRank(a, b) {
    const dt = lastTouch(b).ts - lastTouch(a).ts;
    if (dt) return dt;
    const da = TASK_DONE.indexOf(num(a.status)) >= 0 ? 1 : 0;
    const db = TASK_DONE.indexOf(num(b.status)) >= 0 ? 1 : 0;
    if (da !== db) return da - db;
    const sa = STAGE_ORDER.indexOf(taskName(a));
    const sb = STAGE_ORDER.indexOf(taskName(b));
    if (sa !== sb) return sb - sa;
    const na = String(a.task_batch_no);
    const nb = String(b.task_batch_no);
    return na < nb ? 1 : (na > nb ? -1 : 0);
  }

  const isDone = (t) => TASK_DONE.indexOf(num(t.status)) >= 0;

  // 哪些合流任务要去查任务明细拿 RB 合流库位：只查还在合流区（或正要进合流区）的容器，一个容器查一条。
  // 合流移出已完成的容器已经离开合流区，不查。
  // 一个容器优先查没做完的合流移出（来源库位就是它现在所在的 RB 位），
  // 没有就查最近完成的合流移入（目标库位），再没有就查没做完的合流移入。
  function mergeTargets(tasks) {
    const byContainer = new Map();
    tasks.forEach((t) => {
      if (t.task_type !== 'outbound_merge') return;
      const key = t.releated_order_no + '|' + (t.container_code || t.task_batch_no);
      if (!byContainer.has(key)) byContainer.set(key, []);
      byContainer.get(key).push(t);
    });
    const out = [];
    byContainer.forEach((list) => {
      const outs = list.filter((t) => t.task_sub_type === 'merge_out');
      const ins = list.filter((t) => t.task_sub_type === 'merge_in').sort(taskRank);
      if (outs.some(isDone)) return;
      const pick = outs.filter((t) => !isDone(t)).sort(taskRank)[0] || ins.filter(isDone)[0] || ins[0];
      if (pick) out.push(pick);
    });
    return out;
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

  // 合流移入还没人领取时，库位还没分配，任务明细里是空的（实测 5 条全空），不用去查
  const mergeNotStarted = (t) => t.task_sub_type === 'merge_in' && num(t.status) < 250;

  function mergeLabel(t) {
    if (!t.merge_checked) return '';
    if (t.merge_location) return t.merge_location;
    return mergeNotStarted(t) ? '（还没进合流区）' : '（没查到库位）';
  }

  function staleBucket(hours) {
    if (hours == null) return '没有任务';
    if (hours < 1) return '1 小时内';
    if (hours < 4) return '1~4 小时';
    if (hours < 12) return '4~12 小时';
    if (hours < 24) return '12~24 小时';
    return '超过 24 小时';
  }

  function countText(pairs, order) {
    const idx = (k) => { const i = order ? order.indexOf(k) : -1; return i < 0 ? 99 : i; };
    return pairs.sort((a, b) => idx(a[0]) - idx(b[0]) || String(a[0]).localeCompare(String(b[0])))
      .map((p) => p[0] + ' ' + p[1]).join('；');
  }

  // deep：已经做过深度查询（查过任务和合流库位）的拣选单 → 那次查询的时间。
  // 不传时当作所有拣选单都查过、时间都是 nowSec
  // rcs：RCS 波次列表的原始记录（no = 拣选单号）。其中正在执行的拣选单，拣选单状态改写成「播种中」
  function buildReport(outbound, picks, tasks, nowSec, tz, deep, rcs) {
    const rcsByNo = new Map((rcs || []).map((r) => [String(r.no), r]));
    const isDeep = (no) => !deep || deep.has(no);
    const deepTime = (no) => (deep ? num(deep.get(no)) : nowSec);
    // 应出库日期（最晚出库时间落在哪一天）→ 积压出库单数
    const dayCount = (obs) => {
      const m = {};
      obs.forEach((o) => { const k = dayKey(o.latest_ob_time, tz); m[k] = (m[k] || 0) + 1; });
      return m;
    };
    const obByPick = new Map();
    outbound.forEach((o) => {
      const k = o.pick_order_no || '';
      if (!obByPick.has(k)) obByPick.set(k, []);
      obByPick.get(k).push(o);
    });
    const tkByPick = new Map();
    tasks.forEach((t) => {
      const k = t.releated_order_no;
      if (!tkByPick.has(k)) tkByPick.set(k, []);
      tkByPick.get(k).push(t);
    });
    const pickByNo = new Map(picks.map((p) => [p.pick_order_no, p]));

    const rows = [];
    obByPick.forEach((obs, no) => {
      if (!no) return;
      const p = pickByNo.get(no) || { pick_order_no: no };
      const dq = isDeep(no);
      const at = deepTime(no);
      const tks = dq ? (tkByPick.get(no) || []).slice().sort(taskRank) : [];
      const obStatus = new Map();
      obs.forEach((o) => { const k = label(OB_STATUS, o.outbound_status); obStatus.set(k, (obStatus.get(k) || 0) + 1); });
      const openCnt = new Map();
      let done = 0;
      tks.forEach((t) => {
        if (TASK_DONE.indexOf(num(t.status)) >= 0) { done++; return; }
        const k = taskName(t) + '·' + label(TASK_STATUS, t.status);
        openCnt.set(k, (openCnt.get(k) || 0) + 1);
      });
      const openPairs = Array.from(openCnt.entries());
      const openText = openPairs
        .sort((a, b) => {
          const ia = STAGE_ORDER.indexOf(a[0].split('·')[0]);
          const ib = STAGE_ORDER.indexOf(b[0].split('·')[0]);
          return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a[0].localeCompare(b[0]);
        })
        .map((x) => x[0] + ' ' + x[1]).join('；');
      // 还在合流区的容器各在哪个 RB 库位（merge_checked 由查询那一步标上）
      const locCnt = new Map();
      let mergeContainers = 0;
      tks.forEach((t) => {
        if (!t.merge_checked) return;
        mergeContainers++;
        const loc = mergeLabel(t);
        locCnt.set(loc, (locCnt.get(loc) || 0) + 1);
      });
      const mergeText = Array.from(locCnt.entries())
        .sort((a, b) => a[0].localeCompare(b[0], undefined, { numeric: true }))
        .map((e) => (e[1] > 1 ? e[0] + ' ×' + e[1] : e[0])).join('；');
      const last = tks[0] || null;
      const touch = last ? lastTouch(last) : { ts: 0, act: '' };
      const hours = touch.ts ? Math.round(((at - touch.ts) / 3600) * 10) / 10 : null;
      const obTimes = obs.map((o) => num(o.latest_ob_time)).filter(Boolean);
      const status = (p.pick_order_status == null ? '' : label(PICK_STATUS, p.pick_order_status)) || '（没查到拣选单）';
      const rc = rcsByNo.get(no);
      const sowingNow = !!rc && CONFIG.rcs.sowingStates.indexOf(num(rc.state)) >= 0;
      // 播种完成：做过深度查询、有播种任务、拣选/合流/播种这几步没有没做完的任务。
      // WMS 状态已经到复核阶段的不改（复核比播种靠后），RCS 还在执行的仍算播种中
      const sortTasks = tks.filter((t) => t.task_type === 'sorting').length;
      const sowFinished = dq && sortTasks > 0 && !tks.some((t) => !isDone(t) && SOW_STAGES.indexOf(taskName(t)) >= 0);
      const sowComplete = sowFinished && !sowingNow && CONFIG.pick.pickingStageStatus.indexOf(num(p.pick_order_status)) >= 0;
      rows.push({
        pickNo: no,
        wmsStatus: status,
        rcsState: rc ? num(rc.state) : 0,
        rcsText: rc ? label(RCS_STATE, rc.state) : '',
        sowing: sowingNow,
        sowComplete,
        sortTasks,
        sowDone: rc ? num(rc.orderActualQty) : 0,
        sowTotal: rc ? num(rc.orderExpectQty) : 0,
        sowStart: rc && rc.startTime ? String(rc.startTime) : '',
        deep: dq,
        deepAt: dq ? at : 0,
        days: dayCount(obs),
        pickStatus: sowingNow ? SOWING : (sowComplete ? SOW_DONE : status),
        pickStatusCode: num(p.pick_order_status),
        pickTypeCode: num(p.pick_order_type),
        pickType: p.pick_order_type == null ? '' : label(PICK_TYPE, p.pick_order_type),
        pickingStage: CONFIG.pick.pickingStageStatus.indexOf(num(p.pick_order_status)) >= 0,
        pickingMode: p.picking_mode == null ? '' : label(PICKING_MODE, p.picking_mode),
        autoRebin: p.auto_rebin_key || '',
        wave: p.wave_order_no || (obs[0] && obs[0].wave_order_no) || '',
        pickCreate: num(p.create_time),
        pickEnd: num(p.pick_end_time),
        totalOrders: num(p.outbound_order_num),
        backlog: obs.length,
        obStatusText: countText(Array.from(obStatus.entries()), Object.keys(OB_STATUS).map((k) => OB_STATUS[k])),
        earliestOb: obTimes.length ? Math.min.apply(null, obTimes) : 0,
        taskTotal: tks.length,
        taskDone: done,
        taskOpen: tks.length - done,
        openText,
        lastTs: touch.ts,
        lastAct: touch.act,
        hours,
        lastTask: last ? taskName(last) : '',
        lastTaskStatus: last ? label(TASK_STATUS, last.status) : '',
        lastOperator: last ? (last.operator || '') : '',
        lastContainer: last ? (last.container_code || '') : '',
        lastTaskNo: last ? (last.task_batch_no || '') : '',
        mergeText,
        mergeContainers,
        outbound: obs,
        tasks: tks,
      });
    });
    const noPick = obByPick.get('') || [];
    if (noPick.length) {
      const obStatus = new Map();
      noPick.forEach((o) => { const k = label(OB_STATUS, o.outbound_status); obStatus.set(k, (obStatus.get(k) || 0) + 1); });
      const obTimes = noPick.map((o) => num(o.latest_ob_time)).filter(Boolean);
      rows.push({
        pickNo: NO_PICK, deep: false, deepAt: 0, days: dayCount(noPick),
        wmsStatus: NO_PICK, rcsState: 0, rcsText: '', sowing: false, sowComplete: false, sortTasks: 0, sowDone: 0, sowTotal: 0, sowStart: '',
        pickStatus: NO_PICK, pickStatusCode: 0, pickTypeCode: 0, pickType: '', pickingStage: false, pickingMode: '', autoRebin: '', wave: '',
        pickCreate: 0, pickEnd: 0, totalOrders: 0, backlog: noPick.length,
        obStatusText: countText(Array.from(obStatus.entries())), earliestOb: obTimes.length ? Math.min.apply(null, obTimes) : 0,
        taskTotal: 0, taskDone: 0, taskOpen: 0, openText: '', lastTs: 0, lastAct: '', hours: null,
        lastTask: '', lastTaskStatus: '', lastOperator: '', lastContainer: '', lastTaskNo: '', mergeText: '', mergeContainers: 0,
        outbound: noPick, tasks: [],
      });
    }
    rows.sort((a, b) => b.backlog - a.backlog || a.pickNo.localeCompare(b.pickNo));

    const total = outbound.length;
    const group = (keyFn, order) => {
      const m = new Map();
      rows.forEach((r) => {
        const k = keyFn(r);
        if (k == null) return;
        const g = m.get(k) || { key: k, picks: 0, orders: 0 };
        if (r.pickNo !== NO_PICK) g.picks++;
        g.orders += r.backlog;
        m.set(k, g);
      });
      const list = Array.from(m.values());
      if (order) list.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
      else list.sort((a, b) => b.orders - a.orders);
      list.forEach((g) => { g.share = total ? g.orders / total : 0; });
      return list;
    };
    const obStatusAll = new Map();
    const obDayAll = new Map();
    outbound.forEach((o) => {
      const s = label(OB_STATUS, o.outbound_status);
      obStatusAll.set(s, (obStatusAll.get(s) || 0) + 1);
      const d = dayKey(o.latest_ob_time, tz);
      obDayAll.set(d, (obDayAll.get(d) || 0) + 1);
    });
    const dayKeys = Array.from(obDayAll.keys()).sort();
    // 拣选类型 × 应出库日期；还没有拣选单的出库单单独一行，排最后
    const modeDay = new Map();
    rows.forEach((r) => {
      const k = r.pickNo === NO_PICK ? NO_PICK : (r.pickingMode || '（未知）');
      const g = modeDay.get(k) || { key: k, picks: 0, orders: 0, days: {} };
      if (r.pickNo !== NO_PICK) g.picks++;
      g.orders += r.backlog;
      Object.keys(r.days).forEach((d) => { g.days[d] = (g.days[d] || 0) + r.days[d]; });
      modeDay.set(k, g);
    });
    const deepRows = rows.filter((r) => r.deep && r.pickNo !== NO_PICK);
    // 下面两张小表只统计做过深度查询的拣选单
    const deepOnly = (fn) => (r) => (r.pickNo === NO_PICK || !r.deep ? null : fn(r));
    return {
      asOf: nowSec,
      tz,
      totalOrders: total,
      totalPicks: rows.filter((r) => r.pickNo !== NO_PICK).length,
      noPickOrders: noPick.length,
      deepPicks: deepRows.length,
      deepOrders: deepRows.reduce((s, r) => s + r.backlog, 0),
      sowDonePicks: rows.filter((r) => r.sowComplete).length,
      sowingPicks: rows.filter((r) => r.sowing).length,
      sowingOrders: rows.filter((r) => r.sowing).reduce((s, r) => s + r.backlog, 0),
      rcsMatched: rows.filter((r) => r.rcsState).length,
      rows,
      dayKeys,
      byObStatus: Array.from(obStatusAll.entries()).map((e) => ({ key: e[0], orders: e[1], share: total ? e[1] / total : 0 })),
      byObDay: dayKeys.map((d) => ({ key: d.slice(5), day: d, orders: obDayAll.get(d), share: total ? obDayAll.get(d) / total : 0 })),
      byModeDay: Array.from(modeDay.values()).sort((a, b) => (a.key === NO_PICK) - (b.key === NO_PICK) || b.orders - a.orders),
      byPickStatus: group((r) => r.pickStatus, PICK_STATUS_ORDER),
      byPickingMode: group((r) => (r.pickNo === NO_PICK ? null : (r.pickingMode || '（未知）'))),
      byPickType: group((r) => (r.pickNo === NO_PICK ? null : (r.pickType || '（未知）'))),
      byLastTask: group(deepOnly((r) => (r.lastTask ? r.lastTask + ' / ' + r.lastTaskStatus : '没有任务'))),
      byStale: group(deepOnly((r) => staleBucket(r.hours)), STALE_BUCKETS),
    };
  }

  // ---------- 列筛选 ----------

  const EMPTY = '（空）';
  const NOT_DEEP = '未查';
  const NO_TASK = '没有任务';
  const HAS_DAY = '有积压';
  const NO_DAY = '没有';
  const SIZE_BUCKETS = ['1~9', '10~99', '100~499', '500 以上'];
  const sizeBucket = (n) => (n >= 500 ? SIZE_BUCKETS[3] : (n >= 100 ? SIZE_BUCKETS[2] : (n >= 10 ? SIZE_BUCKETS[1] : (n >= 1 ? SIZE_BUCKETS[0] : EMPTY))));

  // 一行在每一列上的「筛选选项」。文字列就是格子里的值；数量列按档位；
  // 一格里有好几项的列（积压出库单状态、合流库位、还没完成的任务）拆成单项，一行可以同时有几个选项。
  // 深度查询才有的列，没查过的行统一是「未查」
  function rowFacets(r, rep) {
    const isPick = r.pickNo !== NO_PICK;
    const uniq = (list) => Array.from(new Set(list.filter(Boolean)));
    const orEmpty = (list) => (list.length ? list : [EMPTY]);
    const deepCol = (list) => (r.deep ? orEmpty(list) : [isPick ? NOT_DEEP : EMPTY]);
    const f = {
      pickNo: [r.pickNo],
      pickStatus: [r.pickStatus || EMPTY],
      pickingMode: [r.pickingMode || EMPTY],
      pickType: [r.pickType || EMPTY],
      backlog: [sizeBucket(r.backlog)],
      totalOrders: [sizeBucket(r.totalOrders)],
      obStatusText: orEmpty(uniq(r.outbound.map((o) => label(OB_STATUS, o.outbound_status)))),
      earliestOb: [fmtTime(r.earliestOb, rep.tz) || EMPTY],
      lastTs: deepCol([r.lastTs ? fmtTime(r.lastTs, rep.tz).slice(0, 5) : NO_TASK]),
      hours: deepCol([staleBucket(r.hours)]),
      lastTask: deepCol([r.lastTask || NO_TASK]),
      lastTaskStatus: deepCol(uniq([r.lastTaskStatus])),
      mergeText: deepCol(uniq(r.tasks.filter((t) => t.merge_checked).map(mergeLabel))),
      lastOperator: deepCol(uniq([r.lastOperator])),
      lastContainer: deepCol(uniq([r.lastContainer])),
      openText: deepCol(uniq(r.tasks.filter((t) => !isDone(t)).map((t) => taskName(t) + '·' + label(TASK_STATUS, t.status)))),
    };
    rep.dayKeys.forEach((k) => { f['day:' + k] = [r.days[k] ? HAS_DAY : NO_DAY]; });
    return f;
  }

  // 「只看普通拣选单」时这一行要不要显示：类型明确不是普通拣选单的才藏起来；
  // 还没有拣选单的出库单、没查到类型的拣选单照常显示，免得积压被悄悄藏掉
  function isNormalPick(r) {
    return !r.pickTypeCode || r.pickTypeCode === NORMAL_PICK_TYPE;
  }

  // 选项怎么排：有业务先后的按业务先后，其余按文字；「没有任务 / 空 / 未查」排最后
  function sortOptions(colKey, options) {
    let order = [];
    if (colKey === 'pickStatus') order = PICK_STATUS_ORDER;
    else if (colKey === 'pickType') order = Object.keys(PICK_TYPE).map((k) => PICK_TYPE[k]);
    else if (colKey === 'backlog' || colKey === 'totalOrders') order = SIZE_BUCKETS;
    else if (colKey === 'hours') order = STALE_BUCKETS;
    else if (colKey === 'obStatusText') order = Object.keys(OB_STATUS).map((k) => OB_STATUS[k]);
    else if (colKey === 'lastTask') order = STAGE_ORDER;
    else if (colKey === 'lastTaskStatus') order = Object.keys(TASK_STATUS).map((k) => TASK_STATUS[k]);
    else if (colKey.indexOf('day:') === 0) order = [HAS_DAY, NO_DAY];
    const tail = ['（还没进合流区）', '（没查到库位）', NO_PICK, NO_TASK, EMPTY, NOT_DEEP];
    const rank = (o) => {
      const t = tail.indexOf(o);
      if (t >= 0) return 9000 + t;
      const i = order.indexOf(o);
      return i >= 0 ? i : 1000;
    };
    return options.slice().sort((a, b) => rank(a) - rank(b) || String(a).localeCompare(String(b), undefined, { numeric: true }));
  }

  // filters：Map(列 → Set(勾选的选项))。一行在这一列只要有一个选项被勾选就算通过；skipKey 那一列不看
  function passFilters(facets, filters, skipKey) {
    for (const [key, chosen] of filters) {
      if (key === skipKey) continue;
      const mine = facets[key];
      if (!mine) continue;
      if (!mine.some((o) => chosen.has(o))) return false;
    }
    return true;
  }

  // 逐页拉积压出库单。fetchPage(body) 发一次请求并返回接口的 data；onProgress(text) 报进度。
  // 这个接口按创建时间倒序返回，而且只能翻到第 1 万条（再往后报 InnerError）。刚过零点时积压常常上万，
  // 所以一段最多翻 segmentPages 页；还没翻完，就加上「创建时间 ≤ 这一段里最早的创建时间」接着查下一段，
  // 同一秒的单会重复拉到，按单号去重。
  async function collectOutbound(fetchPage, obWindow, onProgress) {
    const cfg = CONFIG.outbound;
    const map = new Map();
    const info = { firstTotal: 0, segments: 0, capHits: 0, stuck: false, unsorted: false };
    let createEnd = 0; // 0 = 不限创建时间
    for (;;) {
      info.segments++;
      let segMin = 0; // 这一段里最早的创建时间
      let more = false; // 这一段没翻完，要另起一段
      for (let p = 1; ; p++) {
        onProgress(info.firstTotal ? '出库单 已拉 ' + map.size + ' / ' + info.firstTotal + ' 张' : '出库单 第 1 页');
        const body = { status: cfg.status, latest_ob_time: obWindow, pagination: { page: p, size: cfg.pageSize } };
        if (createEnd) body.create_time = { end_time: createEnd };
        let data;
        try {
          data = await fetchPage(body);
        } catch (err) {
          // 翻到一半接口报错：多半是碰到了翻页深度上限，从已经拉到的最早创建时间另起一段接着查
          if (err && err.code === 'API' && p > 1 && segMin) { info.capHits++; more = true; break; }
          throw err;
        }
        const list = (data.data && data.data.list) || [];
        const pg = data.pagination || {};
        if (info.segments === 1 && p === 1) info.firstTotal = num(pg.total);
        let pageMax = 0;
        let pageMin = 0;
        list.forEach((o) => {
          map.set(o.consignment_order_no, o);
          const c = num(o.create_time);
          if (c > pageMax) pageMax = c;
          if (c && (!pageMin || c < pageMin)) pageMin = c;
        });
        // 应该是创建时间倒序：这一页最新的不该比前面几页最早的还新。不是的话，分段接着查会漏单
        if (segMin && pageMax > segMin) info.unsorted = true;
        if (pageMin && (!segMin || pageMin < segMin)) segMin = pageMin;
        if (!list.length || p >= Math.max(1, num(pg.total_page))) break;
        if (p >= cfg.segmentPages) { more = true; break; }
      }
      if (!more) break;
      // 下一段的截止时间必须比这一段更早，否则说明同一秒创建的单多到翻不过去
      if (!segMin || (createEnd && segMin >= createEnd)) { info.stuck = true; break; }
      createEnd = segMin;
    }
    return { list: Array.from(map.values()), info };
  }

  // 任务列表翻页时同一秒创建的任务会在页间错位：有重复就说明有漏的。
  // 返回重复任务的创建时间（去重），拿去定点补查
  function tieTimes(pages) {
    const seen = new Set();
    const ties = new Set();
    pages.forEach((list) => list.forEach((t) => {
      if (seen.has(t.task_batch_no)) ties.add(num(t.create_time));
      else seen.add(t.task_batch_no);
    }));
    return Array.from(ties).filter(Boolean).sort((a, b) => b - a);
  }

  function csvText(headers, rows) {
    const cell = (v) => {
      const s = v == null ? '' : String(v);
      return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    // 开头加 BOM，Excel 才会按 UTF-8 打开；用字符编码写，免得源码里藏一个看不见的字符
    return String.fromCharCode(0xFEFF) + [headers].concat(rows).map((r) => r.map(cell).join(',')).join('\r\n');
  }

  if (!IN_PAGE) {
    module.exports = { CONFIG, buildReport, collectOutbound, rowFacets, sortOptions, passFilters, isNormalPick, queryWindows, dayStart, dayKey, fmtTime, lastTouch, taskName, tieTimes, csvText, staleBucket, mergeTargets, rbOf, mergeLabel };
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
        if (String(json.code) !== '0') return reject(fail('API', json.msg || json.message || String(json.code)));
        resolve(json.data || {});
      };
      xhr.onerror = () => reject(fail('NETWORK'));
      xhr.ontimeout = () => reject(fail('TIMEOUT'));
      xhr.send(JSON.stringify(body));
    });
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    if (code === 'RCS_NO_TOKEN') return '还没有 RCS 的登录信息，请在这个浏览器里打开一次 RCS（' + home + '）并登录，再回来点「刷新播种状态」';
    if (code === 'RCS_AUTH') return 'RCS 登录已过期，请重新登录 RCS（' + home + '），再回来点「刷新播种状态」';
    if (code === 'RCS_NETWORK') return '连不上 RCS（' + CONFIG.rcs.origin + '），这台电脑可能不在仓库内网';
    if (code === 'RCS_API' || code === 'RCS_BAD') return 'RCS 返回错误 ' + (err.detail || '');
    return 'RCS 查询出错 ' + (err && err.message ? err.message : String(err));
  }

  // 查 RCS 的波次列表。查不到不算整次查询失败，只是没有播种状态，原因写在 reason 里
  async function loadRcs() {
    const at = Math.floor(Date.now() / 1000);
    try {
      const list = [];
      let pages = 1;
      for (let p = 1; p <= pages && p <= CONFIG.rcs.maxPages; p++) {
        const data = await rcsGet(CONFIG.rcs.apiPath + '?current=' + p + '&size=' + CONFIG.rcs.pageSize);
        (data.records || []).forEach((r) => list.push(r));
        pages = Math.max(1, num(data.pages));
      }
      return { ok: true, list, at, reason: '' };
    } catch (err) {
      return { ok: false, list: [], at, reason: rcsErrorText(err) };
    }
  }

  // 一轮查询里的请求都走这里：一次只发一个、两次之间留间隔、能中途停、有总数上限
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

  // 第一步：积压出库单 → 它们挂的拣选单。只调两个列表接口，请求少
  async function runBase(run, onProgress) {
    const tz = warehouseTz();
    const nowSec = Math.floor(Date.now() / 1000);
    const win = queryWindows(tz, nowSec);
    const whCode = stored('WAREHOUSE_CODE');
    const call = caller(run);

    // 积压出库单：逐页拉，超过 1 万条时自动分段
    const ob = await collectOutbound(
      (body) => call(CONFIG.outbound.apiPath, body, { 'agw-js-conv': 'str' }),
      win.outbound,
      (text) => onProgress(text, run.calls));
    const outbound = ob.list;

    // 这些出库单挂的拣选单，不带状态条件，什么状态都查回来
    const pickNos = Array.from(new Set(outbound.map((o) => o.pick_order_no).filter(Boolean)));
    const picks = [];
    for (let i = 0; i < pickNos.length; i += CONFIG.pick.batchSize) {
      const chunk = pickNos.slice(i, i + CONFIG.pick.batchSize);
      onProgress('拣选单 ' + Math.min(i + chunk.length, pickNos.length) + ' / ' + pickNos.length, run.calls);
      const data = await call(CONFIG.pick.apiPath, {
        pick_order_codes: chunk.join(','),
        pagination: { page: 1, size: CONFIG.pick.batchSize },
      }, { 'agw-js-conv': 'str' });
      const want = new Set(chunk);
      (data.order_list || []).forEach((o) => { if (want.has(o.pick_order_no)) picks.push(o); });
    }

    // 最后问一下 RCS 哪些拣选单正在播种（一个请求，发给 RCS，不算在 WMS 的请求数里）
    onProgress('RCS 播种状态', run.calls);
    const rcs = await loadRcs();

    return { outbound, picks, rcs, tz, whCode, asOf: nowSec, window: win, obInfo: ob.info, calls: run.calls, warehouse: stored('WAREHOUSE_NAME') };
  }

  // 第二步（深度查询）：选中的拣选单 → 名下任务 → 还在合流区的容器的 RB 合流库位
  async function runDeep(run, pickNos, backlogOf, onProgress) {
    const tz = warehouseTz();
    const nowSec = Math.floor(Date.now() / 1000);
    const win = queryWindows(tz, nowSec);
    const call = caller(run);
    const wanted = new Set(pickNos);

    // 拣选单名下的任务
    const taskMap = new Map();
    let taskMissing = 0;
    const batches = Math.ceil(pickNos.length / CONFIG.task.batchSize);
    for (let i = 0; i < pickNos.length; i += CONFIG.task.batchSize) {
      const chunk = pickNos.slice(i, i + CONFIG.task.batchSize);
      const which = '任务 第 ' + (Math.floor(i / CONFIG.task.batchSize) + 1) + ' / ' + batches + ' 批 ';
      const pages = [];
      const batch = new Map();
      let pagesTotal = 1;
      let expect = 0;
      for (let p = 1; p <= pagesTotal; p++) {
        onProgress(which + '第 ' + p + ' / ' + pagesTotal + ' 页', run.calls);
        const data = await call(CONFIG.task.apiPath, {
          cond: { releated_order_no_list: chunk, create_time_range: win.task },
          pagination: { page: p, size: CONFIG.task.pageSize },
        });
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
          onProgress(which + '补漏 ' + (k + 1) + ' / ' + ties.length, run.calls);
          const data = await call(CONFIG.task.apiPath, {
            cond: { releated_order_no_list: chunk, create_time_range: { start_time: ties[k] - 1, end_time: ties[k] + 1 } },
            pagination: { page: 1, size: CONFIG.task.pageSize },
          });
          (data.task_batch_list || []).forEach((t) => batch.set(t.task_batch_no, t));
        }
      }
      // 还不够：多半是翻页期间又新建了任务，新任务排在最前面，重拉第一页补上
      if (batch.size < expect) {
        onProgress(which + '补最新一页', run.calls);
        const data = await call(CONFIG.task.apiPath, {
          cond: { releated_order_no_list: chunk, create_time_range: win.task },
          pagination: { page: 1, size: CONFIG.task.pageSize },
        });
        (data.task_batch_list || []).forEach((t) => batch.set(t.task_batch_no, t));
        expect = num((data.pagination || {}).total) || expect;
      }
      taskMissing += Math.max(0, expect - batch.size);
      batch.forEach((t, k) => { if (wanted.has(t.releated_order_no)) taskMap.set(k, t); });
    }
    const tasks = Array.from(taskMap.values());

    // 还在合流区的容器：逐个查任务明细，拿 RB 合流库位。积压出库单多的拣选单先查
    const targets = mergeTargets(tasks)
      .sort((a, b) => (backlogOf.get(b.releated_order_no) || 0) - (backlogOf.get(a.releated_order_no) || 0) ||
        String(a.releated_order_no).localeCompare(String(b.releated_order_no)));
    targets.filter(mergeNotStarted).forEach((t) => { t.merge_checked = true; t.merge_location = ''; });
    const lookups = targets.filter((t) => !mergeNotStarted(t));
    const todo = lookups.slice(0, CONFIG.merge.maxCalls);
    for (let i = 0; i < todo.length; i++) {
      onProgress('合流库位 ' + (i + 1) + ' / ' + todo.length, run.calls);
      const data = await call(CONFIG.merge.apiPath, { task_batch_no: todo[i].task_batch_no, pagination: { page: 1, size: 10 } });
      todo[i].merge_checked = true;
      todo[i].merge_location = rbOf(data.task_list || [], todo[i]);
    }

    return { tasks, asOf: nowSec, tz, taskMissing, mergeChecked: todo.length, mergeSkipped: lookups.length - todo.length, calls: run.calls };
  }

  // ---------- 界面 ----------

  const UI_CSS = [
    ':host { all: initial; }',
    '* { box-sizing: border-box; font-family: "Segoe UI", "Microsoft YaHei", Arial, sans-serif; }',
    // 平时只露出一条窄边，鼠标移上去才整条滑出，不挡 WMS 表格右侧的操作列
    '.tab { position: fixed; right: 0; top: 58%; z-index: 2147483000; writing-mode: vertical-rl; padding: 14px 7px 14px 14px;',
    '  background: #0e7c86; color: #fff; font-size: 13px; letter-spacing: 2px; border-radius: 8px 0 0 8px;',
    '  cursor: pointer; user-select: none; transform: translateX(calc(100% - 10px)); transition: transform 0.15s; }',
    '.tab:hover { transform: none; }',
    '.ov { position: fixed; inset: 0; z-index: 2147483001; display: none; flex-direction: column; background: #f2f3f5; color: #1d2129; font-size: 13px; }',
    '.ov.on { display: flex; }',
    '.hd { display: flex; align-items: center; gap: 12px; padding: 12px 20px; background: #1d2129; color: #fff; }',
    '.ttl { font-size: 18px; font-weight: 600; }',
    '.wh { margin-left: auto; font-size: 13px; opacity: 0.85; }',
    '.hb { border: 1px solid rgba(255,255,255,0.5); background: transparent; color: #fff; font-size: 13px; padding: 6px 12px; border-radius: 6px; cursor: pointer; }',
    '.hb:hover { background: rgba(255,255,255,0.12); }',
    '.hb:disabled { opacity: 0.4; cursor: default; }',
    '.bd { flex: 1; min-height: 0; overflow: auto; padding: 16px 20px; display: flex; flex-direction: column; gap: 14px; }',
    '.st { font-size: 14px; line-height: 1.5; padding: 10px 14px; border-radius: 8px; white-space: pre-line; }',
    '.st.idle { background: #e5e6eb; color: #4e5969; }',
    '.st.loading { background: #e8f3ff; color: #165dff; }',
    '.st.ok { background: #e8ffea; color: #00761c; }',
    '.st.warn { background: #fff7e8; color: #b25e00; }',
    '.st.err { background: #ffece8; color: #c9190c; }',
    '.cards { display: flex; flex-wrap: wrap; gap: 12px; }',
    '.card { background: #fff; border-radius: 8px; padding: 12px 16px; min-width: 150px; }',
    '.card .k { color: #86909c; font-size: 12px; }',
    '.card .v { font-size: 24px; font-weight: 700; margin-top: 4px; }',
    '.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; }',
    '.box { background: #fff; border-radius: 8px; padding: 12px 14px; min-width: 0; display: flex; flex-direction: column; gap: 8px; }',
    '.box.wide { grid-column: 1 / -1; }',
    '.bh { font-size: 14px; font-weight: 600; }',
    '.bar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }',
    '.bar input[type=text] { font-size: 13px; padding: 6px 10px; border: 1px solid #c9cdd4; border-radius: 6px; width: 260px; outline: none; }',
    '.bar input[type=text]:focus { border-color: #165dff; }',
    '.bar label { display: flex; align-items: center; gap: 4px; cursor: pointer; user-select: none; }',
    '.bar button { font-size: 13px; padding: 6px 12px; border: 1px solid #c9cdd4; border-radius: 6px; background: #fff; color: #1d2129; cursor: pointer; }',
    '.bar button:hover { border-color: #165dff; color: #165dff; }',
    '.bar button.pri { background: #0e7c86; border-color: #0e7c86; color: #fff; font-weight: 600; }',
    '.bar button.pri:hover { background: #0a646c; border-color: #0a646c; color: #fff; }',
    '.bar button:disabled { opacity: 0.45; cursor: default; pointer-events: none; }',
    '.bar .sp { margin-left: auto; }',
    '.selbar { padding: 8px 10px; background: #f2fafa; border: 1px solid #cfe9eb; border-radius: 6px; }',
    '.selbar .n { font-weight: 600; }',
    '.tw { overflow: auto; max-height: 70vh; border-radius: 6px; }',
    'table { width: 100%; border-collapse: collapse; font-size: 13px; }',
    'th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid #e5e6eb; white-space: nowrap; }',
    'th { position: sticky; top: 0; background: #f7f8fa; color: #4e5969; font-weight: 600; z-index: 1; }',
    // 主表有两行表头：上面一行是分组，下面一行是列名
    'tr.grp th { height: 30px; padding-top: 0; padding-bottom: 0; text-align: center; background: #e9ecf0; color: #1d2129; border-left: 2px solid #fff; }',
    'tr.grp + tr th { top: 29px; }',
    // 表头上的筛选按钮，和点开后的选项面板
    '.fb { display: inline-flex; align-items: center; justify-content: center; width: 18px; height: 18px; margin-left: 4px; border-radius: 4px;',
    '  color: #a9aeb8; vertical-align: -4px; cursor: pointer; }',
    '.fb:hover { background: #dfe2e8; color: #165dff; }',
    '.fb.on { background: #0e7c86; color: #fff; }',
    '.fp { position: fixed; z-index: 6; width: 280px; display: none; flex-direction: column; background: #fff; border: 1px solid #c9cdd4;',
    '  border-radius: 8px; box-shadow: 0 8px 28px rgba(0,0,0,0.2); font-size: 13px; color: #1d2129; }',
    '.fp.on { display: flex; }',
    '.fp .fh { padding: 10px 12px 6px; font-weight: 600; }',
    '.fp input[type=text] { margin: 0 12px 6px; font-size: 13px; padding: 5px 8px; border: 1px solid #c9cdd4; border-radius: 6px; outline: none; }',
    '.fp input[type=text]:focus { border-color: #165dff; }',
    '.fp .fa { display: flex; gap: 14px; padding: 0 12px 6px; }',
    '.fp .fa a { color: #165dff; cursor: pointer; user-select: none; }',
    '.fp .fl { flex: 1; min-height: 60px; overflow: auto; border-top: 1px solid #e5e6eb; border-bottom: 1px solid #e5e6eb; padding: 4px 0; }',
    '.fp label { display: flex; align-items: center; gap: 8px; padding: 5px 12px; cursor: pointer; user-select: none; }',
    '.fp label:hover { background: #f2f3f5; }',
    '.fp label.zero { color: #a9aeb8; }',
    '.fp .fg { padding: 8px 12px 2px; font-size: 12px; color: #86909c; }',
    '.fp label input { width: 15px; height: 15px; margin: 0; flex: none; cursor: pointer; }',
    '.fp label .t { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }',
    '.fp label .c { color: #86909c; font-variant-numeric: tabular-nums; }',
    '.fp .ff { display: flex; align-items: center; gap: 8px; padding: 8px 12px; }',
    '.fp .ff .hint { flex: 1; }',
    '.fp .ff button { font-size: 13px; padding: 5px 14px; border: 1px solid #0e7c86; border-radius: 6px; background: #0e7c86; color: #fff; cursor: pointer; }',
    'th.sortable { cursor: pointer; user-select: none; }',
    'th.sortable:hover { color: #165dff; }',
    'td.r, th.r { text-align: right; font-variant-numeric: tabular-nums; }',
    'td.wrap { white-space: normal; min-width: 220px; }',
    // 宽度写死 36px：拣选单号那一列固定在左边时要紧贴着它
    'th.ck, td.ck { width: 36px; min-width: 36px; max-width: 36px; padding: 0 4px 0 10px; text-align: center; cursor: pointer; }',
    '.ck input { width: 15px; height: 15px; margin: 0; vertical-align: middle; cursor: pointer; }',
    // 表格横向滚动时，勾选框和拣选单号两列固定在左边
    '.pinned th { z-index: 2; }',
    '.pinned td.ck, .pinned td.no { position: sticky; z-index: 1; background: #fff; }',
    '.pinned td.ck, .pinned th.ck { left: 0; }',
    '.pinned td.no, .pinned th.pin { left: 36px; }',
    '.pinned th.ck, .pinned th.pin { z-index: 3; }',
    'td.day { background: #f7fbfb; }',
    'td.muted { color: #a9aeb8; }',
    'td.sow { color: #0e7c86; font-weight: 600; }',
    'td.sowdone { color: #00761c; font-weight: 600; }',
    '.warnText { color: #b25e00; }',
    'tr.row { cursor: pointer; }',
    'tr.row:hover td { background: #f7f8fa; }',
    'tr.row.open td { background: #e8f3ff; }',
    'tr.row.sel td { background: #e3f4f5; }',
    'td.no { font-weight: 600; }',
    'td.stale { color: #c9190c; font-weight: 600; }',
    'tr.detail > td { padding: 10px 12px 14px 28px; background: #fafbfc; white-space: normal; }',
    '.dwrap { display: flex; gap: 16px; align-items: flex-start; flex-wrap: wrap; }',
    '.dbox { flex: 1; min-width: 420px; }',
    '.dbox .tw { max-height: 320px; border: 1px solid #e5e6eb; background: #fff; }',
    '.dh { font-weight: 600; margin-bottom: 6px; display: flex; align-items: center; gap: 10px; }',
    '.dh button, .empty button { font-size: 12px; padding: 2px 8px; border: 1px solid #c9cdd4; border-radius: 5px; background: #fff; cursor: pointer; }',
    '.empty button { margin-left: 8px; border-color: #0e7c86; color: #0e7c86; }',
    '.empty { color: #86909c; padding: 14px 8px; }',
    '.hint { color: #86909c; font-size: 12px; line-height: 1.6; }',
  ].join('\n');

  const host = document.createElement('div');
  host.id = 'ttp-backlog-host';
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

  const tab = el('div', 'tab', '积压明细');
  tab.title = '过去一周积压出库单 → 拣选单 → 任务进度';
  const ov = el('div', 'ov');
  const hd = el('div', 'hd');
  const ttl = el('div', 'ttl', '一周积压明细');
  const whEl = el('div', 'wh');
  const runBtn = el('button', 'hb', '重新查询');
  runBtn.title = '重新拉积压出库单和拣选单；已经做过的深度查询结果会清空';
  const stopBtn = el('button', 'hb', '停止');
  const closeBtn = el('button', 'hb', '返回 WMS  ✕');
  hd.append(ttl, whEl, runBtn, stopBtn, closeBtn);
  const bd = el('div', 'bd');
  const st = el('div', 'st idle', '还没有查询');
  const content = el('div', '');
  content.style.cssText = 'display:flex;flex-direction:column;gap:14px;';
  bd.append(st, content);
  const fpanel = el('div', 'fp'); // 列筛选的选项面板，点表头的筛选按钮才显示
  ov.append(hd, bd, fpanel);
  root.append(tab, ov);

  // base：第一步的结果（出库单 + 拣选单）；tasks / deep：深度查询累计下来的任务和查过的拣选单；
  // colFilters：列 → 勾选的选项（没有这一列 = 不筛选）；filterOpen：选项面板现在开着的是哪一列
  const state = {
    run: null, base: null, tasks: new Map(), deep: new Map(), report: null, selected: new Set(),
    sortKey: 'backlog', sortDir: -1, filter: '', staleOnly: false, open: new Set(),
    normalOnly: true, // 明细默认只看普通拣选单
    colFilters: new Map(), filterOpen: null,
    hiddenCols: new Set(), // 不显示的列；日期那一组列整组算一个，记成 DAYS_KEY
  };

  // 选了显示哪些列要记住，刷新页面、下次打开都不用重选。优先存在油猴里，没有油猴时存在页面的 localStorage
  const DAYS_KEY = '#days';
  const COLS_PANEL = '#cols';
  const HIDDEN_STORE = 'ttpBacklogHiddenCols';
  function loadHiddenCols() {
    try {
      const raw = gm.get ? gm.get(HIDDEN_STORE, '') : localStorage.getItem(HIDDEN_STORE);
      const list = raw ? JSON.parse(raw) : [];
      // 拣选单号这一列固定显示，即使存的内容里有它也不认
      if (Array.isArray(list)) state.hiddenCols = new Set(list.filter((k) => typeof k === 'string' && k !== 'pickNo'));
    } catch (e) { /* 存的内容坏了就当没存过，全部显示 */ }
  }
  function saveHiddenCols() {
    const raw = JSON.stringify(Array.from(state.hiddenCols));
    try { if (gm.set) gm.set(HIDDEN_STORE, raw); else localStorage.setItem(HIDDEN_STORE, raw); } catch (e) { /* 存不了就只在这次有效 */ }
  }
  loadHiddenCols();

  function setStatus(kind, text) {
    st.className = 'st ' + kind;
    st.textContent = text;
  }

  function pct(x) { return (x * 100).toFixed(1) + '%'; }

  function simpleTable(headers, rows, rightCols) {
    const t = el('table');
    const hr = el('tr');
    headers.forEach((h, i) => hr.appendChild(el('th', rightCols && rightCols.indexOf(i) >= 0 ? 'r' : '', h)));
    t.appendChild(el('thead')).appendChild(hr);
    const tb = t.appendChild(el('tbody'));
    rows.forEach((r) => {
      const tr = el('tr');
      r.forEach((v, i) => tr.appendChild(el('td', rightCols && rightCols.indexOf(i) >= 0 ? 'r' : '', v == null ? '' : String(v))));
      tb.appendChild(tr);
    });
    return t;
  }

  function groupBox(title, firstCol, list, withPicks) {
    const box = el('div', 'box');
    box.appendChild(el('div', 'bh', title));
    const headers = withPicks ? [firstCol, '拣选单数', '积压出库单', '占比'] : [firstCol, '积压出库单', '占比'];
    const rows = list.map((g) => (withPicks ? [g.key, g.picks, g.orders, pct(g.share)] : [g.key, g.orders, pct(g.share)]));
    box.appendChild(simpleTable(headers, rows, withPicks ? [1, 2, 3] : [1, 2]));
    return box;
  }

  // 拣选类型 × 应出库日期：每种拣选类型在每一天各积压多少张出库单
  function pivotBox(rep) {
    const box = el('div', 'box wide');
    box.appendChild(el('div', 'bh', '拣选类型 × 应出库日期（积压出库单数）'));
    const headers = ['拣选类型', '拣选单数', '积压出库单'].concat(rep.dayKeys.map((k) => k.slice(5)));
    const rows = rep.byModeDay.map((g) => [g.key, g.picks || '', g.orders].concat(rep.dayKeys.map((k) => g.days[k] || '')));
    rows.push(['合计', rep.totalPicks, rep.totalOrders].concat(rep.dayKeys.map((k) => rep.byModeDay.reduce((s, g) => s + (g.days[k] || 0), 0))));
    const tw = el('div', 'tw');
    const table = simpleTable(headers, rows, headers.map((h, i) => i).slice(1));
    Array.from(table.querySelectorAll('tbody tr:last-child td')).forEach((td) => { td.style.fontWeight = '600'; });
    tw.appendChild(table);
    box.appendChild(tw);
    return box;
  }

  // 主表的列分三组：第一步就有的、按应出库日期拆开的积压数、深度查询后才有的
  const BASE_COLS = [
    { key: 'pickNo', name: '拣选单号', cls: 'no' },
    { key: 'pickStatus', name: '拣选单状态' },
    { key: 'pickingMode', name: '拣选类型' },
    { key: 'pickType', name: '拣选单类型' },
    { key: 'backlog', name: '积压出库单', num: true },
    { key: 'totalOrders', name: '拣选单总单数', num: true, fmt: (r) => (r.totalOrders ? String(r.totalOrders) : '') },
    { key: 'obStatusText', name: '积压出库单状态' },
    { key: 'earliestOb', name: '最早应出库时间', num: true, fmt: (r, rep) => fmtTime(r.earliestOb, rep.tz) },
  ];
  const DEEP_COLS = [
    { key: 'lastTs', name: '最后更新时间', num: true, fmt: (r, rep) => fmtTime(r.lastTs, rep.tz) },
    { key: 'hours', name: '距查询时', num: true, fmt: (r) => (r.hours == null ? '' : r.hours + ' 小时') },
    { key: 'lastTask', name: '最后更新的任务', fmt: (r) => (r.lastTask ? r.lastTask + '（' + r.lastAct + '）' : '') },
    { key: 'lastTaskStatus', name: '任务状态' },
    { key: 'mergeText', name: '合流库位' },
    { key: 'lastOperator', name: '操作人' },
    { key: 'lastContainer', name: '容器' },
    { key: 'openText', name: '还没完成的任务', cls: 'wrap' },
  ].map((c) => Object.assign(c, { deep: true }));

  function tableCols(rep) {
    const days = rep.dayKeys.map((k) => ({
      key: 'day:' + k, name: k.slice(5) || '（无）', num: true, cls: 'day', day: true,
      val: (r) => r.days[k] || 0,
      fmt: (r) => (r.days[k] ? String(r.days[k]) : ''),
      tip: '应出库时间（最晚出库时间）在 ' + k + ' 这一天的积压出库单数',
    }));
    // 去掉用户选了不显示的列。拣选单号固定显示；日期列整组一起显示或隐藏
    const shown = (c) => c.key === 'pickNo' || !state.hiddenCols.has(c.key);
    const base = BASE_COLS.filter(shown);
    const dayCols = state.hiddenCols.has(DAYS_KEY) ? [] : days;
    const deep = DEEP_COLS.filter(shown);
    return { base, days: dayCols, deep, all: base.concat(dayCols, deep) };
  }

  // 每行的筛选选项算一次存起来；重新汇总后行对象是新的，旧的自然作废
  const facetCache = new WeakMap();
  function facetsOf(r) {
    let f = facetCache.get(r);
    if (!f) { f = rowFacets(r, state.report); facetCache.set(r, f); }
    return f;
  }

  // 搜索框、「只看普通拣选单」和「只看停了多久」这几个条件
  function matchesBasics(r, q) {
    if (state.normalOnly && !isNormalPick(r)) return false;
    if (state.staleOnly && !(r.hours != null && r.hours >= CONFIG.staleHours)) return false;
    if (!q) return true;
    return [r.pickNo, r.pickStatus, r.pickingMode, r.pickType, r.wave, r.lastTask, r.lastTaskStatus, r.lastOperator, r.lastContainer, r.openText, r.mergeText]
      .some((v) => String(v || '').toLowerCase().indexOf(q) >= 0);
  }

  function visibleRows(cols) {
    const rep = state.report;
    const q = state.filter.trim().toLowerCase();
    let rows = rep.rows.filter((r) => matchesBasics(r, q) && passFilters(facetsOf(r), state.colFilters));
    // 排序的那一列不在表里了（被隐藏，或日期换了），就按积压出库单数排
    const col = cols.all.find((c) => c.key === state.sortKey) || BASE_COLS.find((c) => c.key === 'backlog');
    const value = (r) => (col.val ? col.val(r) : r[col.key]);
    rows = rows.slice().sort((a, b) => {
      const cmp = col.num ? (num(value(a)) - num(value(b))) : String(value(a) || '').localeCompare(String(value(b) || ''));
      return cmp * state.sortDir || a.pickNo.localeCompare(b.pickNo);
    });
    return rows;
  }

  function detailCell(r, rep, span) {
    const td = el('td');
    td.colSpan = span;
    const wrap = el('div', 'dwrap');

    if (r.pickNo !== NO_PICK) {
      const tb = el('div', 'dbox');
      if (!r.deep) {
        tb.appendChild(el('div', 'dh', '任务'));
        const empty = el('div', 'empty', '这张拣选单还没做深度查询，任务进度和合流库位还没查。');
        const one = el('button', '', '只查这一张');
        one.addEventListener('click', (ev) => { ev.stopPropagation(); startDeep([r.pickNo]); });
        empty.appendChild(one);
        tb.appendChild(empty);
      } else {
        tb.appendChild(el('div', 'dh', '任务（' + r.tasks.length + ' 条，按最后变动时间倒序；查于 ' + fmtTime(r.deepAt, rep.tz) + '）'));
        const tw = el('div', 'tw');
        if (r.tasks.length) {
          tw.appendChild(simpleTable(
            ['任务', '状态', '容器', '合流库位', '创建', '领取', '开始', '完成', '操作人', '应作业', '实际', '任务批次号'],
            r.tasks.map((t) => [taskName(t), label(TASK_STATUS, t.status), t.container_code || '',
              mergeLabel(t),
              fmtTime(t.create_time, rep.tz), fmtTime(t.fetch_time, rep.tz), fmtTime(t.start_time, rep.tz), fmtTime(t.finish_time, rep.tz),
              t.operator || '', num(t.expected_qty), num(t.actual_qty), t.task_batch_no]),
            [9, 10]));
        } else {
          tw.appendChild(el('div', 'empty', '任务列表里没有这张拣选单的任务'));
        }
        tb.appendChild(tw);
      }
      wrap.appendChild(tb);
    }

    const ob = el('div', 'dbox');
    const dh = el('div', 'dh', '积压出库单（' + r.outbound.length + ' 张）');
    const copyBtn = el('button', '', '复制单号');
    copyBtn.addEventListener('click', (ev) => {
      ev.stopPropagation();
      const text = r.outbound.map((o) => o.consignment_order_no).join('\n');
      const done = () => { copyBtn.textContent = '已复制'; setTimeout(() => { copyBtn.textContent = '复制单号'; }, 1500); };
      if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => { copyBtn.textContent = '复制失败'; });
      else copyBtn.textContent = '浏览器不支持复制';
    });
    dh.appendChild(copyBtn);
    ob.appendChild(dh);
    const ow = el('div', 'tw');
    ow.appendChild(simpleTable(
      ['出库单号', '状态', '最晚出库时间', '货主', '物流服务', '件数'],
      r.outbound.slice().sort((a, b) => num(a.latest_ob_time) - num(b.latest_ob_time)).map((o) => [
        o.consignment_order_no, label(OB_STATUS, o.outbound_status), fmtTime(o.latest_ob_time, rep.tz),
        Array.isArray(o.owner_name_list) ? o.owner_name_list.join('/') : (o.owner_name || ''), o.logistic_service || '', num(o.good_qty)]),
      [5]));
    ob.appendChild(ow);

    wrap.appendChild(ob);
    td.appendChild(wrap);
    return td;
  }

  let tableWrap = null;
  let tableBody = null;
  let tableHead = null;
  let countEl = null;
  let clearBtn = null;
  let colsBtn = null;
  let selEl = null;
  let deepBtn = null;
  let headBox = null;
  let shownRows = [];

  const selectable = (r) => r.pickNo !== NO_PICK;

  // 勾选变了只刷新这一条提示和按钮，不重画整张表
  function renderSel() {
    if (!state.report || !selEl) return;
    const rows = state.report.rows.filter((r) => selectable(r) && state.selected.has(r.pickNo));
    const orders = rows.reduce((s, r) => s + r.backlog, 0);
    selEl.textContent = rows.length ? '已选 ' + rows.length + ' 张拣选单 / ' + orders + ' 张积压出库单' : '还没勾选拣选单';
    deepBtn.textContent = rows.length ? '深度查询选中的 ' + rows.length + ' 张' : '深度查询';
    deepBtn.disabled = !rows.length || !!state.run;
    if (headBox) {
      const can = shownRows.filter(selectable);
      const n = can.filter((r) => state.selected.has(r.pickNo)).length;
      headBox.checked = can.length > 0 && n === can.length;
      headBox.indeterminate = n > 0 && n < can.length;
    }
  }

  // ---------- 列筛选的选项面板 ----------

  function funnelIcon() {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('width', '12');
    svg.setAttribute('height', '12');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M1.5 2h13l-5 6.2V14l-3-1.6V8.2z');
    path.setAttribute('fill', 'currentColor');
    svg.appendChild(path);
    return svg;
  }

  function closeFilter() {
    state.filterOpen = null;
    fpanel.classList.remove('on');
  }

  // 面板贴在这一列表头的正下方；表格重画后表头是新的，要重新对一次位置
  function placeFilter() {
    // 这个面板也用来选显示哪些列，那时贴在「选择显示的列」按钮下面
    const th = state.filterOpen === COLS_PANEL ? colsBtn
      : (tableHead && Array.from(tableHead.querySelectorAll('th')).find((x) => x.dataset.key === state.filterOpen));
    if (!th) { closeFilter(); return; }
    const r = th.getBoundingClientRect();
    fpanel.style.left = Math.max(8, Math.min(r.left, window.innerWidth - 280 - 12)) + 'px';
    fpanel.style.top = (r.bottom + 2) + 'px';
    fpanel.style.maxHeight = Math.max(200, window.innerHeight - r.bottom - 16) + 'px';
  }

  function openFilter(col) {
    const rep = state.report;
    const q = state.filter.trim().toLowerCase();
    // 这一列出现过的全部选项，以及每个选项有几行。行数按其他列的筛选和搜索条件算，这一列自己的筛选不算进去
    const counts = new Map();
    const seen = new Set();
    rep.rows.forEach((r) => {
      const mine = facetsOf(r)[col.key] || [];
      mine.forEach((o) => seen.add(o));
      if (!matchesBasics(r, q) || !passFilters(facetsOf(r), state.colFilters, col.key)) return;
      mine.forEach((o) => counts.set(o, (counts.get(o) || 0) + 1));
    });
    const options = sortOptions(col.key, Array.from(seen));
    const current = state.colFilters.get(col.key);
    const chosen = new Set(current ? options.filter((o) => current.has(o)) : options);
    let word = '';

    const apply = () => {
      // 全勾上等于不筛选
      if (chosen.size === options.length) state.colFilters.delete(col.key); else state.colFilters.set(col.key, new Set(chosen));
      renderRows();
    };

    state.filterOpen = col.key;
    fpanel.textContent = '';
    fpanel.appendChild(el('div', 'fh', '筛选：' + (col.day ? '应出库 ' : '') + col.name));
    const list = el('div', 'fl');
    const shown = () => options.filter((o) => !word || String(o).toLowerCase().indexOf(word) >= 0);
    const drawList = () => {
      list.textContent = '';
      const items = shown();
      items.forEach((o) => {
        const n = counts.get(o) || 0;
        const row = el('label', n ? '' : 'zero');
        const box = el('input');
        box.type = 'checkbox';
        box.checked = chosen.has(o);
        box.addEventListener('change', () => {
          if (box.checked) chosen.add(o); else chosen.delete(o);
          apply();
        });
        const text = el('span', 't', o);
        text.title = o;
        row.append(box, text, el('span', 'c', String(n)));
        list.appendChild(row);
      });
      if (!items.length) list.appendChild(el('div', 'empty', '没有匹配的选项'));
    };
    if (options.length > 8) {
      const search = el('input');
      search.type = 'text';
      search.placeholder = '搜选项';
      search.addEventListener('input', () => { word = search.value.trim().toLowerCase(); drawList(); });
      fpanel.appendChild(search);
    }
    // 全选 / 全不选只动当前列出来的选项，先搜再点就是「只要搜到的这些」
    const acts = el('div', 'fa');
    const allOn = el('a', '', '全选');
    allOn.addEventListener('click', () => { shown().forEach((o) => chosen.add(o)); drawList(); apply(); });
    const allOff = el('a', '', '全不选');
    allOff.addEventListener('click', () => { shown().forEach((o) => chosen.delete(o)); drawList(); apply(); });
    const only = el('a', '', '只要搜到的');
    only.title = '只勾选搜索框搜到的选项，其余全部去掉';
    only.addEventListener('click', () => { const keep = shown(); chosen.clear(); keep.forEach((o) => chosen.add(o)); drawList(); apply(); });
    acts.append(allOn, allOff);
    if (options.length > 8) acts.appendChild(only);
    fpanel.appendChild(acts);
    fpanel.appendChild(list);
    const foot = el('div', 'ff');
    const done = el('button', '', '完成');
    done.addEventListener('click', closeFilter);
    foot.append(el('span', 'hint', '右边的数字是拣选单张数'), done);
    fpanel.appendChild(foot);
    drawList();
    fpanel.classList.add('on');
    placeFilter();
  }

  // 点面板外面、按 Esc、滚动页面，都收起面板
  root.addEventListener('mousedown', (ev) => {
    if (!state.filterOpen) return;
    const t = ev.target;
    if (fpanel.contains(t) || (t.closest && t.closest('.fb, .colsbtn'))) return;
    closeFilter();
  });
  root.addEventListener('keydown', (ev) => { if (ev.key === 'Escape' && state.filterOpen) closeFilter(); });
  bd.addEventListener('scroll', () => { if (state.filterOpen) closeFilter(); });

  // 选择显示哪些列：和列筛选共用一个面板，勾上的显示，去掉勾的不显示
  function openColumns() {
    const rep = state.report;
    const dayCount = rep.dayKeys.length;
    const groups = [
      ['拣选单（第一步查出来的）', BASE_COLS.map((c) => ({ key: c.key, name: c.name, fixed: c.key === 'pickNo' }))],
      ['应出库日期', [{ key: DAYS_KEY, name: '各天积压出库单数（' + dayCount + ' 列）' }]],
      ['深度查询结果', DEEP_COLS.map((c) => ({ key: c.key, name: c.name }))],
    ];
    const apply = () => {
      // 藏起来的列如果正在筛选，筛选一并取消，免得表里少了行又看不出是哪一列筛的
      state.hiddenCols.forEach((k) => {
        if (k === DAYS_KEY) Array.from(state.colFilters.keys()).forEach((f) => { if (f.indexOf('day:') === 0) state.colFilters.delete(f); });
        else state.colFilters.delete(k);
      });
      saveHiddenCols();
      renderRows();
    };
    state.filterOpen = COLS_PANEL;
    fpanel.textContent = '';
    fpanel.appendChild(el('div', 'fh', '选择显示的列'));
    const list = el('div', 'fl');
    const drawList = () => {
      list.textContent = '';
      groups.forEach((g) => {
        list.appendChild(el('div', 'fg', g[0]));
        g[1].forEach((c) => {
          const row = el('label', c.fixed ? 'zero' : '');
          const box = el('input');
          box.type = 'checkbox';
          box.checked = c.fixed || !state.hiddenCols.has(c.key);
          box.disabled = !!c.fixed;
          box.addEventListener('change', () => {
            if (box.checked) state.hiddenCols.delete(c.key); else state.hiddenCols.add(c.key);
            apply();
          });
          row.append(box, el('span', 't', c.name + (c.fixed ? '（固定显示）' : '')));
          list.appendChild(row);
        });
      });
    };
    const acts = el('div', 'fa');
    const allOn = el('a', '', '全部显示');
    allOn.addEventListener('click', () => { state.hiddenCols.clear(); drawList(); apply(); });
    const baseOnly = el('a', '', '只留第一步的列');
    baseOnly.title = '深度查询结果那几列先不显示，等查了再勾回来';
    baseOnly.addEventListener('click', () => { DEEP_COLS.forEach((c) => state.hiddenCols.add(c.key)); drawList(); apply(); });
    acts.append(allOn, baseOnly);
    fpanel.appendChild(acts);
    fpanel.appendChild(list);
    const foot = el('div', 'ff');
    const done = el('button', '', '完成');
    done.addEventListener('click', closeFilter);
    foot.append(el('span', 'hint', '会记住，下次打开还是这样'), done);
    fpanel.appendChild(foot);
    drawList();
    fpanel.classList.add('on');
    placeFilter();
  }

  function clearFilters() {
    state.colFilters.clear();
    closeFilter();
    renderRows();
  }

  function renderRows() {
    const rep = state.report;
    const cols = tableCols(rep);
    const rows = visibleRows(cols);
    shownRows = rows;
    const span = cols.all.length + 1;

    tableHead.textContent = '';
    const grp = el('tr', 'grp');
    const groupTh = (text, n) => { if (!n) return; const th = el('th', '', text); th.colSpan = n; grp.appendChild(th); };
    groupTh('拣选单（第一步查出来的）', cols.base.length + 1);
    groupTh('应出库日期：各天积压出库单数', cols.days.length);
    groupTh('深度查询结果：任务进度和合流库位', cols.deep.length);
    tableHead.appendChild(grp);

    const hr = el('tr');
    const ckTh = el('th', 'ck');
    headBox = el('input');
    headBox.type = 'checkbox';
    headBox.title = '全选 / 取消当前列表里的拣选单';
    const toggleAll = () => {
      const can = shownRows.filter(selectable);
      const allOn = can.length > 0 && can.every((r) => state.selected.has(r.pickNo));
      can.forEach((r) => { if (allOn) state.selected.delete(r.pickNo); else state.selected.add(r.pickNo); });
      renderRows();
    };
    ckTh.addEventListener('click', (ev) => { ev.preventDefault(); toggleAll(); });
    ckTh.appendChild(headBox);
    hr.appendChild(ckTh);
    cols.all.forEach((c) => {
      const mark = state.sortKey === c.key ? (state.sortDir > 0 ? ' ▲' : ' ▼') : '';
      const th = el('th', 'sortable' + (c.num ? ' r' : '') + (c.key === 'pickNo' ? ' pin' : ''), c.name + mark);
      th.dataset.key = c.key;
      if (c.tip) th.title = c.tip;
      th.addEventListener('click', () => {
        if (state.sortKey === c.key) state.sortDir = -state.sortDir;
        else { state.sortKey = c.key; state.sortDir = c.num ? -1 : 1; }
        renderRows();
      });
      // 筛选按钮：点它不排序，只开关这一列的选项面板；这一列在筛选时按钮是实心的
      const fb = el('span', 'fb' + (state.colFilters.has(c.key) ? ' on' : ''));
      fb.title = state.colFilters.has(c.key) ? '这一列正在筛选，点开修改' : '筛选这一列';
      fb.appendChild(funnelIcon());
      fb.addEventListener('click', (ev) => {
        ev.stopPropagation();
        if (state.filterOpen === c.key) closeFilter(); else openFilter(c);
      });
      th.appendChild(fb);
      hr.appendChild(th);
    });
    tableHead.appendChild(hr);

    tableBody.textContent = '';
    rows.forEach((r) => {
      const tr = el('tr', 'row' + (state.open.has(r.pickNo) ? ' open' : '') + (state.selected.has(r.pickNo) ? ' sel' : ''));
      const ck = el('td', 'ck');
      if (selectable(r)) {
        const box = el('input');
        box.type = 'checkbox';
        box.checked = state.selected.has(r.pickNo);
        // 整个格子都能点，不用对准小方框；点勾选不展开这一行
        ck.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (ev.target !== box) box.checked = !box.checked;
          if (box.checked) state.selected.add(r.pickNo); else state.selected.delete(r.pickNo);
          tr.classList.toggle('sel', box.checked);
          renderSel();
        });
        ck.appendChild(box);
      } else {
        ck.addEventListener('click', (ev) => ev.stopPropagation());
      }
      tr.appendChild(ck);
      cols.all.forEach((c) => {
        let text = c.fmt ? c.fmt(r, rep) : (r[c.key] == null ? '' : String(r[c.key]));
        let cls = (c.cls || '') + (c.num ? ' r' : '');
        if (c.deep && !r.deep) {
          text = c.key === 'lastTs' && selectable(r) ? '未查' : '';
          if (text) cls += ' muted';
        } else if (c.key === 'lastTs' && r.deep && !r.lastTs) {
          text = '没有任务';
          cls += ' muted';
        }
        if (c.key === 'hours' && r.hours != null && r.hours >= CONFIG.staleHours) cls += ' stale';
        const td = el('td', cls.trim(), text);
        // 拣选单状态这一格：RCS 里有这张拣选单时，鼠标移上去能看到 RCS 的状态和播种进度，以及 WMS 原来的状态
        if (c.key === 'pickStatus' && r.rcsState) {
          if (r.sowing) td.classList.add('sow');
          td.title = 'RCS 波次状态：' + r.rcsText + '，已播 ' + r.sowDone + ' / ' + r.sowTotal + ' 单' + (r.sowStart ? '，开始于 ' + r.sowStart : '') +
            '\nWMS 拣选单状态：' + r.wmsStatus;
        }
        // 播种完成是从深度查询的任务里判断出来的，提示里写清依据和 WMS 原来的状态
        if (c.key === 'pickStatus' && r.sowComplete) {
          td.classList.add('sowdone');
          td.title = '播种任务 ' + r.sortTasks + ' 条已全部完成，拣选、合流也没有没做完的任务（深度查询于 ' + fmtTime(r.deepAt, rep.tz) + '）' +
            '\nWMS 拣选单状态：' + r.wmsStatus;
        }
        tr.appendChild(td);
      });
      tr.addEventListener('click', () => {
        if (state.open.has(r.pickNo)) state.open.delete(r.pickNo); else state.open.add(r.pickNo);
        renderRows();
      });
      tableBody.appendChild(tr);
      if (state.open.has(r.pickNo)) {
        const dtr = el('tr', 'detail');
        dtr.appendChild(detailCell(r, rep, span));
        tableBody.appendChild(dtr);
      }
    });
    const filtered = state.colFilters.size;
    if (!rows.length) {
      const tr = el('tr');
      const td = el('td', 'empty', '没有符合条件的拣选单' + (filtered ? '（有 ' + filtered + ' 列在筛选，点上面的「清除筛选」恢复）' : ''));
      td.colSpan = span;
      tr.appendChild(td);
      tableBody.appendChild(tr);
    }
    const orders = rows.reduce((s, r) => s + r.backlog, 0);
    // 「只看普通拣选单」藏掉了多少，写出来，免得以为积压只有这些
    const other = state.normalOnly ? rep.rows.filter((r) => !isNormalPick(r)) : [];
    countEl.textContent = '当前 ' + rows.length + ' 行 / ' + orders + ' 张出库单' +
      (other.length ? '（另有 ' + other.length + ' 张其他类型的拣选单 / ' + other.reduce((s, r) => s + r.backlog, 0) + ' 张出库单没显示）' : '');
    clearBtn.style.display = filtered ? '' : 'none';
    clearBtn.textContent = '清除筛选（' + filtered + ' 列）';
    renderSel();
    if (state.filterOpen) placeFilter();
  }

  function download(name, text) {
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    root.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }

  function exportCsv(kind) {
    const rep = state.report;
    if (!rep) return;
    const p = tzParts(rep.tz, rep.asOf);
    const two = (n) => String(n).padStart(2, '0');
    const stamp = p.y + two(p.mo) + two(p.d) + '_' + two(p.h) + two(p.mi);
    const t = (sec) => fmtTime(sec, rep.tz);
    if (kind === 'pick') {
      // 没做深度查询的拣选单，任务相关的列留空，不写 0
      const dq = (r, v) => (r.deep ? v : '');
      download('积压拣选单明细_' + stamp + '.csv', csvText(
        ['拣选单号', '拣选单状态', 'WMS拣选单状态', 'RCS波次状态', 'RCS已播单数', 'RCS应播单数', '拣选类型', '拣选单类型', '自动播种', '波次号', '拣选单创建时间', '拣选结束时间', '拣选单总单数', '积压出库单数', '积压出库单状态',
          '最早应出库时间'].concat(rep.dayKeys.map((k) => '应出库 ' + k.slice(5)), ['是否已深度查询', '深度查询时间',
          '任务总数', '已完成任务数', '未完成任务数', '还没完成的任务', '最后更新时间', '距查询时(小时)', '最后动作',
          '最后更新的任务', '任务状态', '操作人', '容器', '任务批次号', '合流库位', '在合流区的容器数']),
        rep.rows.map((r) => [r.pickNo, r.pickStatus, r.wmsStatus, r.rcsText, r.rcsState ? r.sowDone : '', r.rcsState ? r.sowTotal : '',
          r.pickingMode, r.pickType, r.autoRebin, r.wave, t(r.pickCreate), t(r.pickEnd), r.totalOrders || '', r.backlog,
          r.obStatusText, t(r.earliestOb)].concat(rep.dayKeys.map((k) => r.days[k] || ''), [r.pickNo === NO_PICK ? '' : (r.deep ? '是' : '否'), t(r.deepAt),
          dq(r, r.taskTotal), dq(r, r.taskDone), dq(r, r.taskOpen), r.openText, t(r.lastTs), r.hours == null ? '' : r.hours, r.lastAct,
          r.lastTask, r.lastTaskStatus, r.lastOperator, r.lastContainer, r.lastTaskNo, r.mergeText, r.mergeContainers || '']))));
    } else if (kind === 'task') {
      const rows = [];
      rep.rows.forEach((r) => r.tasks.forEach((k) => rows.push([r.pickNo, r.pickStatus, k.task_batch_no, taskName(k), TASK_SUB[k.task_sub_type] || k.task_sub_type || '',
        label(TASK_STATUS, k.status), t(k.create_time), t(k.fetch_time), t(k.start_time), t(k.finish_time), t(lastTouch(k).ts),
        k.operator || '', k.op_mode || '', k.container_code || '', mergeLabel(k),
        num(k.expected_qty), num(k.actual_qty)])));
      download('积压拣选单任务明细_' + stamp + '.csv', csvText(
        ['拣选单号', '拣选单状态', '任务批次号', '任务', '任务子类型', '任务状态', '创建时间', '领取时间', '开始时间', '完成时间', '最后变动时间',
          '操作人', '作业方式', '容器', '合流库位', '应作业数量', '实际数量'], rows));
    } else {
      const rows = [];
      rep.rows.forEach((r) => r.outbound.forEach((o) => rows.push([o.consignment_order_no, o.gfc_outbound_order_no || '', label(OB_STATUS, o.outbound_status),
        t(o.latest_ob_time), t(o.create_time), r.pickNo === NO_PICK ? '' : r.pickNo, r.pickStatus, r.pickingMode, o.wave_order_no || '', t(o.pick_completed_time),
        Array.isArray(o.owner_name_list) ? o.owner_name_list.join('/') : (o.owner_name || ''), o.logistic_service || '', o.sort_code || '',
        num(o.good_qty), o.pkg_no || ''])));
      download('积压出库单明细_' + stamp + '.csv', csvText(
        ['出库单号', 'OBF单号', '出库单状态', '最晚出库时间', '出库单创建时间', '拣选单号', '拣选单状态', '拣选类型', '波次号', '拣选完成时间', '货主', '物流服务',
          '分拣码', '件数', '包裹号'], rows));
    }
  }

  // 用第一步的结果 + 目前累计的深度查询结果重算一遍
  function rebuild() {
    const b = state.base;
    const rep = buildReport(b.outbound, b.picks, Array.from(state.tasks.values()), b.asOf, b.tz, state.deep, b.rcs.list);
    rep.window = b.window;
    rep.warehouse = b.warehouse;
    state.report = rep;
    // 日期列随查询日期变：筛的那一天已经不在表里了，这一列的筛选就去掉
    Array.from(state.colFilters.keys()).forEach((k) => {
      if (k.indexOf('day:') === 0 && rep.dayKeys.indexOf(k.slice(4)) < 0) state.colFilters.delete(k);
    });
  }

  function renderReport() {
    const rep = state.report;
    // 深度查询完重画时，页面和表格都留在原来滚到的位置
    const keep = { page: bd.scrollTop, top: tableWrap ? tableWrap.scrollTop : 0, left: tableWrap ? tableWrap.scrollLeft : 0 };
    closeFilter();
    content.textContent = '';
    if (!rep) return;

    const cards = el('div', 'cards');
    const card = (k, v) => { const c = el('div', 'card'); c.append(el('div', 'k', k), el('div', 'v', String(v))); return c; };
    cards.append(card('积压出库单', rep.totalOrders), card('对应拣选单', rep.totalPicks), card('还没有拣选单的出库单', rep.noPickOrders),
      card('已深度查询的拣选单', rep.deepPicks + ' / ' + rep.totalPicks));
    content.appendChild(cards);
    const w = rep.window.outbound;
    content.appendChild(el('div', 'hint', '出库单和拣选单查于 ' + fmtTime(rep.asOf, rep.tz) + '（' + rep.tz + '）；积压范围 = 应出库时间（最晚出库时间）在 ' +
      fmtTime(w.start_time, rep.tz) + ' ~ ' + fmtTime(w.end_time, rep.tz) + ' 之间、还没出库的出库单。'));
    // 播种状态来自 RCS，变化快，可以单独刷新，不用重拉出库单
    const rc = state.base.rcs;
    const rcsLine = el('div', 'bar');
    rcsLine.appendChild(el('span', rc.ok ? 'hint' : 'hint warnText', rc.ok
      ? '播种状态来自 RCS，查于 ' + fmtTime(rc.at, rep.tz) + '：RCS 里有 ' + rc.list.length + ' 个波次，积压拣选单里有 ' + rep.sowingPicks +
        ' 张正在播种（' + rep.sowingOrders + ' 张积压出库单），它们的拣选单状态显示为「播种中」。'
      : '播种状态没查到：' + rc.reason + '。'));
    const rcsBtn = el('button', '', '刷新播种状态');
    rcsBtn.addEventListener('click', refreshRcs);
    rcsLine.appendChild(rcsBtn);
    content.appendChild(rcsLine);

    const box = el('div', 'box');
    const bar = el('div', 'bar');
    const search = el('input');
    search.type = 'text';
    search.placeholder = '搜拣选单号 / 状态 / 拣选类型 / 任务 / 操作人 / 容器';
    search.value = state.filter;
    search.addEventListener('input', () => { state.filter = search.value; renderRows(); });
    const normalLabel = el('label');
    const normalBox = el('input');
    normalBox.type = 'checkbox';
    normalBox.checked = state.normalOnly;
    normalBox.addEventListener('change', () => { state.normalOnly = normalBox.checked; closeFilter(); renderRows(); });
    normalLabel.append(normalBox, document.createTextNode('只看普通拣选单'));
    normalLabel.title = '勾上时，补拣单等其他类型的拣选单不显示；还没有拣选单的出库单那一行照常显示';
    const staleLabel = el('label');
    const staleBox = el('input');
    staleBox.type = 'checkbox';
    staleBox.checked = state.staleOnly;
    staleBox.addEventListener('change', () => { state.staleOnly = staleBox.checked; renderRows(); });
    staleLabel.append(staleBox, document.createTextNode('只看停了 ' + CONFIG.staleHours + ' 小时以上的（要先深度查询）'));
    countEl = el('span', 'hint');
    clearBtn = el('button', '', '清除筛选');
    clearBtn.style.display = 'none';
    clearBtn.addEventListener('click', clearFilters);
    colsBtn = el('button', 'sp colsbtn', '选择显示的列');
    colsBtn.addEventListener('click', () => { if (state.filterOpen === COLS_PANEL) closeFilter(); else openColumns(); });
    const b1 = el('button', '', '导出拣选单明细');
    const b2 = el('button', '', '导出任务明细');
    const b3 = el('button', '', '导出出库单明细');
    b1.addEventListener('click', () => exportCsv('pick'));
    b2.addEventListener('click', () => exportCsv('task'));
    b3.addEventListener('click', () => exportCsv('outbound'));
    bar.append(el('div', 'bh', '拣选单明细'), search, normalLabel, staleLabel, countEl, clearBtn, colsBtn, b1, b2, b3);
    box.appendChild(bar);

    const selbar = el('div', 'bar selbar');
    deepBtn = el('button', 'pri', '深度查询');
    deepBtn.addEventListener('click', () => startDeep(Array.from(state.selected)));
    selEl = el('span', 'n');
    const allBtn = el('button', '', '全选当前列表');
    allBtn.addEventListener('click', () => { shownRows.filter(selectable).forEach((r) => state.selected.add(r.pickNo)); renderRows(); });
    const todoBtn = el('button', '', '选还没查的');
    todoBtn.addEventListener('click', () => { shownRows.filter((r) => selectable(r) && !r.deep).forEach((r) => state.selected.add(r.pickNo)); renderRows(); });
    const noneBtn = el('button', '', '清空勾选');
    noneBtn.addEventListener('click', () => { state.selected.clear(); renderRows(); });
    selbar.append(deepBtn, selEl, allBtn, todoBtn, noneBtn,
      el('span', 'hint', '深度查询 = 去查勾选的拣选单的任务进度和合流库位。选得越多请求越多、越久，可以分几次查，结果会累加。'));
    box.appendChild(selbar);

    box.appendChild(el('div', 'hint', '点一行展开这张拣选单的积压出库单（深度查询后还有任务）；点表头排序，点表头右边的漏斗按这一列的选项筛选，右上「选择显示的列」可以把不看的列收起来。日期列 = 应出库时间（最晚出库时间）落在那一天的积压出库单数。' +
      '拣选单状态里的「播种中」来自 RCS；「播种完成」要深度查询后才有，指播种任务全部完成、WMS 状态还没到复核。' +
      '最后更新时间 = 该拣选单名下任务的 创建/领取/开始/完成 里最晚的一个。合流库位 = 还没做完合流移出的容器所在的 RB 库位，×N 是容器数。'));
    tableWrap = el('div', 'tw');
    tableWrap.addEventListener('scroll', () => { if (state.filterOpen) closeFilter(); });
    const table = el('table', 'pinned');
    tableHead = table.appendChild(el('thead'));
    tableBody = table.appendChild(el('tbody'));
    tableWrap.appendChild(table);
    box.appendChild(tableWrap);
    content.appendChild(box);

    const grid = el('div', 'grid');
    grid.append(
      pivotBox(rep),
      groupBox('按拣选单状态', '拣选单状态', rep.byPickStatus, true),
      groupBox('按拣选类型', '拣选类型', rep.byPickingMode, true),
      groupBox('按拣选单类型', '拣选单类型', rep.byPickType, true),
      groupBox('积压出库单按状态', '出库单状态', rep.byObStatus, false));
    if (rep.deepPicks) {
      const scope = '（只算已深度查询的 ' + rep.deepPicks + ' 张）';
      grid.append(
        groupBox('按最后更新的任务' + scope, '任务 / 状态', rep.byLastTask, true),
        groupBox('按最后更新距查询时多久' + scope, '距查询时', rep.byStale, true));
    }
    content.appendChild(grid);

    renderRows();
    bd.scrollTop = keep.page;
    tableWrap.scrollTop = keep.top;
    tableWrap.scrollLeft = keep.left;
  }

  function errorText(err) {
    const code = err && err.code;
    if (code === 'NO_WAREHOUSE') return '没有读到当前仓库，请先在 WMS 里选好仓库再点「重新查询」。';
    if (code === 'HTTP' || code === 'PARSE') return '请求失败（' + code + ' ' + (err.detail || '') + '），登录可能已失效，请重新登录 WMS 后刷新页面。';
    if (code === 'API') return 'WMS 返回错误：' + err.detail;
    if (code === 'NETWORK' || code === 'TIMEOUT') return '网络不通或请求超时，请稍后再试。';
    if (code === 'TOO_MANY') return '请求数超过上限 ' + err.detail + ' 次，已停止。一次少选几张拣选单，或调大脚本顶部的 maxCalls。';
    if (code === 'CANCELLED') return '已停止，这一次没有结果。';
    return '出错了：' + (err && err.message ? err.message : String(err));
  }

  function setRunning(on) {
    runBtn.disabled = on;
    stopBtn.disabled = !on;
    renderSel();
  }

  // 第一步：拉积压出库单和它们的拣选单，列出来等勾选
  async function start() {
    if (state.run) return;
    const run = { cancelled: false, calls: 0 };
    state.run = run;
    setRunning(true);
    setStatus('loading', '开始查积压出库单…');
    try {
      const base = await runBase(run, (text, calls) => { run.step = text; setStatus('loading', '第一步查询中：' + text + '（已发 ' + calls + ' 个请求）'); });
      state.base = base;
      state.tasks.clear();
      state.deep.clear();
      state.open.clear();
      rebuild();
      const rep = state.report;
      const alive = new Set(rep.rows.map((r) => r.pickNo));
      Array.from(state.selected).forEach((no) => { if (!alive.has(no)) state.selected.delete(no); });
      const info = base.obInfo;
      // 查询要几十秒，期间一直有单出库，拉到的比开始时的总数少几张是正常的
      const gap = info.firstTotal - rep.totalOrders;
      let msg = '第一步查完：积压出库单 ' + rep.totalOrders + ' 张，挂在 ' + rep.totalPicks + ' 张拣选单上，发了 ' + base.calls + ' 个请求。';
      if (info.segments > 1) msg += '单量超过接口一次能翻的上限，分了 ' + info.segments + ' 段拉取。';
      if (gap > 0) msg += '比开始查询时的总数 ' + info.firstTotal + ' 少 ' + gap + ' 张，一般是查询期间出库了。';
      if (base.rcs.ok) msg += 'RCS 显示其中 ' + rep.sowingPicks + ' 张拣选单正在播种。';
      msg += '\n在下面勾选要细查的拣选单，再点「深度查询」查它们的任务进度和合流库位。';
      const notes = [];
      if (!base.rcs.ok) notes.push('播种状态没查到（' + base.rcs.reason + '），拣选单状态都是 WMS 的');
      if (info.stuck) notes.push('同一秒创建的出库单太多，后面的翻不过去，结果不全');
      if (info.unsorted && info.segments > 1) notes.push('接口返回的顺序和预期不一样，分段拉取可能漏单');
      if (gap > Math.max(20, info.firstTotal * 0.01)) notes.push('少的 ' + gap + ' 张超出了正常波动，可能有单没拉到，隔一会儿再查一次');
      if (notes.length) msg += '\n注意：' + notes.join('；') + '。';
      setStatus(notes.length ? 'warn' : 'ok', msg);
      renderReport();
    } catch (err) {
      const cancelled = err && err.code === 'CANCELLED';
      setStatus(cancelled ? 'idle' : 'err', errorText(err) + (!cancelled && run.step ? '\n出错的那一步：' + run.step + '（已发 ' + run.calls + ' 个请求）' : '') +
        (state.report ? '\n下面仍是上一次的结果。' : ''));
    } finally {
      state.run = null;
      setRunning(false);
    }
  }

  // 第二步：对勾选的拣选单查任务和合流库位，结果累加到已有的结果上
  // 只重新问一次 RCS，出库单和拣选单不动
  async function refreshRcs() {
    if (state.run || !state.base) return;
    state.run = { cancelled: false, calls: 0 };
    setRunning(true);
    setStatus('loading', '正在向 RCS 查播种状态…');
    try {
      const rc = await loadRcs();
      state.base.rcs = rc;
      rebuild();
      renderReport();
      setStatus(rc.ok ? 'ok' : 'warn', rc.ok
        ? '播种状态已刷新：积压拣选单里有 ' + state.report.sowingPicks + ' 张正在播种。出库单和拣选单还是 ' + fmtTime(state.base.asOf, state.base.tz) + ' 查的。'
        : '播种状态没查到：' + rc.reason + '。');
    } finally {
      state.run = null;
      setRunning(false);
    }
  }

  async function startDeep(list) {
    if (state.run || !state.base || !state.report) return;
    const known = new Set(state.report.rows.filter(selectable).map((r) => r.pickNo));
    const nos = Array.from(new Set(list || [])).filter((no) => known.has(no));
    if (!nos.length) { setStatus('warn', '先在拣选单明细里勾选要查的拣选单，再点「深度查询」。'); return; }
    if (stored('WAREHOUSE_CODE') !== state.base.whCode) { setStatus('warn', '当前仓库和第一步查询时不一样了，请先点「重新查询」。'); return; }
    const run = { cancelled: false, calls: 0 };
    state.run = run;
    setRunning(true);
    setStatus('loading', '开始深度查询 ' + nos.length + ' 张拣选单…');
    try {
      const backlogOf = new Map(state.report.rows.map((r) => [r.pickNo, r.backlog]));
      const res = await runDeep(run, nos, backlogOf,
        (text, calls) => { run.step = text; setStatus('loading', '深度查询中（' + nos.length + ' 张拣选单）：' + text + '（已发 ' + calls + ' 个请求）'); });
      // 这些拣选单以前查过的任务先清掉，换成这次的
      const done = new Set(nos);
      Array.from(state.tasks.entries()).forEach((e) => { if (done.has(e[1].releated_order_no)) state.tasks.delete(e[0]); });
      res.tasks.forEach((t) => state.tasks.set(t.task_batch_no, t));
      nos.forEach((no) => { state.deep.set(no, res.asOf); state.selected.delete(no); });
      rebuild();
      let msg = '深度查询完成（' + fmtTime(res.asOf, res.tz) + '）：' + nos.length + ' 张拣选单，' + res.tasks.length + ' 条任务，查了 ' + res.mergeChecked +
        ' 个容器的合流库位，这次发了 ' + res.calls + ' 个请求。已深度查询的拣选单共 ' + state.report.deepPicks + ' / ' + state.report.totalPicks + ' 张。';
      const sowDoneNow = state.report.rows.filter((r) => done.has(r.pickNo) && r.sowComplete).length;
      if (sowDoneNow) msg += '其中 ' + sowDoneNow + ' 张播种任务已全部完成，拣选单状态显示为「播种完成」。';
      const notes = [];
      if (res.taskMissing > 0) notes.push('任务列表可能漏了 ' + res.taskMissing + ' 条，个别拣选单的最后更新时间可能偏早');
      if (res.mergeSkipped > 0) notes.push('在合流区的容器太多，还有 ' + res.mergeSkipped + ' 个容器的合流库位没查（一次最多 ' + CONFIG.merge.maxCalls + ' 个），少选几张再查一次可以补上');
      if (notes.length) msg += '\n注意：' + notes.join('；') + '。';
      setStatus(notes.length ? 'warn' : 'ok', msg);
      renderReport();
    } catch (err) {
      const cancelled = err && err.code === 'CANCELLED';
      setStatus(cancelled ? 'idle' : 'err', errorText(err) + (!cancelled && run.step ? '\n出错的那一步：' + run.step + '（已发 ' + run.calls + ' 个请求）' : '') +
        '\n下面仍是之前的结果。');
    } finally {
      state.run = null;
      setRunning(false);
    }
  }

  function open() {
    ov.classList.add('on');
    whEl.textContent = stored('WAREHOUSE_NAME');
    // 第一次打开直接查第一步；之后再打开只显示上次结果，要新数据点「重新查询」
    if (!state.report && !state.run) start();
  }

  function close() {
    ov.classList.remove('on');
  }

  tab.addEventListener('click', open);
  closeBtn.addEventListener('click', close);
  runBtn.addEventListener('click', start);
  stopBtn.addEventListener('click', () => { if (state.run) { state.run.cancelled = true; setStatus('loading', '正在停止…'); } });
  setRunning(false);

  // select / deep 主要给调试和模拟页用：勾选一批拣选单、对一批拣选单做深度查询
  PAGE.__ttpBacklog = {
    open, close, start,
    refreshRcs,
    deep: startDeep,
    select: (list) => { state.selected = new Set((list || []).filter((no) => no !== NO_PICK)); if (state.report) renderRows(); },
    // 给某一列设筛选：setFilter('pickingMode', ['先拣后分+自动播种'])；第二个参数不传就是取消这一列的筛选
    setFilter: (key, list) => { if (list) state.colFilters.set(key, new Set(list)); else state.colFilters.delete(key); if (state.report) renderRows(); },
    getReport: () => state.report,
    config: CONFIG,
  };

  // 挂在 <html> 下而不是 <body> 里，页面框架重绘 body 时不会被带走
  document.documentElement.appendChild(host);
})();
