// ==UserScript==
// @name         TTP WMS 拣选容器标签打印
// @namespace    yqn.ttp.pick-label
// @version      1.3.1
// @description  在 TikTok WMS 页面内扫描拣选容器号，打印 4x6 标签（人播/机播 + 拣选单号 + 拣选完成日期；拣选中且合流流入未完成的标「待合流」和 RB 合流库位）
// @homepageURL  https://github.com/yeyuancheng1206-png/TT-dashboardscripts
// @updateURL    https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-pick-label.user.js
// @downloadURL  https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-pick-label.user.js
// @match        https://wms-ttp.tiktokw.us/*
// @run-at       document-idle
// @grant        none
// @noframes
// ==/UserScript==

(function () {
  'use strict';
  if (window.__ttpPickLabel) return;

  const CONFIG = {
    apiPath: '/api/v1/supply_chain_wms/pc/outbound/list_pick_order_request',
    // 查询条件与拣选单列表页一致；状态 301 = 拣选中，302 = 已拣选
    query: {
      pick_order_status: [301, 302],
      pick_order_type_list: [1, 3, 4, 5, 7, 9, 10],
      zone_pick_moding_list: [1],
    },
    pageSize: 50,
    // 拣选中的单再查任务中心：有未完成的合流流入任务才打印，标签标「待合流」
    mergeIn: {
      apiPath: '/api/v1/supply_chain_wms/pc/base/task/list_task_batch',
      subTypes: ['merge_in'],
      unfinishedStatus: [100, 200, 250, 300, 350],
      lookbackDays: 7, // 任务创建时间范围，与任务中心页面默认的近 7 天一致
      pageSize: 20,
    },
    // 待合流的标签上加印 RB 合流库位，取自任务详情页的「任务明细」（一次只能查一个任务批次号）
    mergeLoc: {
      enabled: true,
      apiPath: '/api/v1/supply_chain_wms/pc/base/task/list_task',
      claimedStatus: 250, // 合流移入任务到「已领取」才分配库位，没领取的不去查
      useFinished: true, // 本容器还没分配库位时，看同一张拣选单已完成合流移入的容器放在哪
      finishedStatus: [500],
      maxLookups: 2, // 一次扫码最多查几条任务明细
      pageSize: 10,
    },
    bizType: 'FBT',
    fallbackCountry: 'US',
    timeoutMs: 15000,
    duplicateScanMs: 3000, // 同一容器在这段时间内重复扫到，按扫码枪连读忽略
    fallbackTimeZone: 'America/New_York',
    historyMax: 30,
    label: {
      printerDpi: 203, // 条码线宽按打印机点数取整，300dpi 的机器改成 300
      showBarcode: true,
      showContainer: true,
    },
  };
  const STATUS_PICKING = 301;
  const OPEN_KEY = 'ttpPickLabel.open';
  const OPEN_HASH = '#pick-label';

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
    return stored('WAREHOUSE_TIMEZONE_IDENTIFIER') || CONFIG.fallbackTimeZone;
  }

  function fmtDateTime(ms, tz) {
    const build = (zone) => ({
      date: new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms),
      time: new Intl.DateTimeFormat('en-US', { timeZone: zone, hour: 'numeric', minute: '2-digit', hour12: true }).format(ms),
    });
    try {
      return build(tz);
    } catch (e) {
      return build(CONFIG.fallbackTimeZone);
    }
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
      'language': document.documentElement.lang || 'en',
      'rpc-persist-lane-c-whbiztype': CONFIG.bizType,
      'rpc-persist-lane-c-whcode': whCode,
      'rpc-persist-lane-c-whdomain': location.host,
      'tz-name': warehouseTz(),
      'x-referer': location.href,
    }, extraHeaders);
    return new Promise((resolve, reject) => {
      // 必须用页面自己的 XMLHttpRequest：WMS 的安全组件挂在它上面，会自动补签名参数
      const xhr = new XMLHttpRequest();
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

  // 两个接口各自带的请求头，与 WMS 页面自己发的保持一致
  function queryPickOrders(containerCode) {
    const body = Object.assign({}, CONFIG.query, {
      pick_container_list: [containerCode],
      pagination: { page: 1, size: CONFIG.pageSize },
    });
    return wmsPost(CONFIG.apiPath, body, { 'agw-js-conv': 'str' }).then((data) => data.order_list || []);
  }

  function warehouseCountry() {
    try {
      const raw = sessionStorage.getItem('LS_USER') || localStorage.getItem('LS_USER') || '';
      const m = raw.match(/"warehouseCountry"\s*:\s*"([A-Z]{2})"/);
      if (m) return m[1];
    } catch (e) { /* 读不到就用默认国家 */ }
    return CONFIG.fallbackCountry;
  }

  // 仓库时区的「N 天前 0 点 ~ 今天 23:59:59」，任务中心页面默认就是这个范围
  function taskTimeRange() {
    const now = Math.floor(Date.now() / 1000);
    let secOfDay = now % 86400;
    try {
      const parts = new Intl.DateTimeFormat('en-US', {
        timeZone: warehouseTz(), hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
      }).formatToParts(now * 1000);
      const num = (type) => Number(parts.find((p) => p.type === type).value);
      secOfDay = num('hour') * 3600 + num('minute') * 60 + num('second');
    } catch (e) { /* 时区不认识时退回按 UTC 算，范围只差几小时 */ }
    const dayStart = now - secOfDay;
    return { start_time: dayStart - CONFIG.mergeIn.lookbackDays * 86400, end_time: dayStart + 86399 };
  }

  // 拣选单名下指定状态的合流流入任务
  function listMergeIn(pickOrderNo, statusList) {
    const body = {
      cond: {
        releated_order_no_list: [pickOrderNo],
        status_list: statusList,
        create_time_range: taskTimeRange(),
        task_sub_type_list: CONFIG.mergeIn.subTypes,
      },
      pagination: { page: 1, size: CONFIG.mergeIn.pageSize },
    };
    return wmsPost(CONFIG.mergeIn.apiPath, body, { 'rpc-persist-lane-c-whcountry': warehouseCountry() })
      .then((data) => (data.task_batch_list || []).filter((t) => String(t.releated_order_no) === String(pickOrderNo)));
  }

  // 未完成的：有就算待合流
  const queryMergeIn = (pickOrderNo) => listMergeIn(pickOrderNo, CONFIG.mergeIn.unfinishedStatus);
  // 已完成的：只用来看同一张拣选单的其他容器放在哪个合流库位
  const queryMergeInDone = (pickOrderNo) => listMergeIn(pickOrderNo, CONFIG.mergeLoc.finishedStatus);

  // 任务明细：每行带来源库位、目标库位
  function queryTaskDetail(taskBatchNo) {
    const body = { task_batch_no: taskBatchNo, pagination: { page: 1, size: CONFIG.mergeLoc.pageSize } };
    return wmsPost(CONFIG.mergeLoc.apiPath, body, { 'rpc-persist-lane-c-whcountry': warehouseCountry() })
      .then((data) => data.task_list || []);
  }

  const sameCode = (a, b) => String(a || '').trim().toUpperCase() === String(b || '').trim().toUpperCase();

  // 合流移入的目标库位就是合流库位（RB-xx）。明细里有这个容器的行就只看它的，没有就看全部行
  function locOf(rows, containerCode) {
    const list = rows || [];
    const mine = list.filter((r) => sameCode(r.operate_unit_code, containerCode));
    const found = [];
    (mine.length ? mine : list).forEach((r) => {
      const to = String(r.to_inventory_location_code || '').trim();
      const from = String(r.from_inventory_location_code || '').trim();
      const loc = /^RB/i.test(to) ? to : (/^RB/i.test(from) ? from : to);
      if (loc && found.indexOf(loc) < 0) found.push(loc);
    });
    return found.join(' / ');
  }

  // 找合流库位。先看扫的这个容器自己的合流移入任务，再看同一张拣选单的其他容器；
  // 未完成的任务里都没有库位时，再看已完成合流移入的容器。own 表示库位是不是这个容器自己的
  async function findMergeLoc(code, pickOrderNo, tasks) {
    const cfg = CONFIG.mergeLoc;
    const ownFirst = (timeKey) => (a, b) => (sameCode(b.container_code, code) - sameCode(a.container_code, code)) ||
      (Number(b[timeKey] || 0) - Number(a[timeKey] || 0));
    let left = cfg.maxLookups;
    const lookup = async (list) => {
      for (const t of list) {
        if (left <= 0) break;
        if (!t.task_batch_no) continue;
        left--;
        const loc = locOf(await api.queryTaskDetail(t.task_batch_no), t.container_code);
        if (loc) return { loc, own: sameCode(t.container_code, code) };
      }
      return null;
    };
    let hit = await lookup(tasks.filter((t) => Number(t.status) >= cfg.claimedStatus).sort(ownFirst('create_time')));
    if (!hit && cfg.useFinished && left > 0) {
      hit = await lookup((await api.queryMergeInDone(pickOrderNo)).sort(ownFirst('finish_time')));
    }
    return hit || { loc: '', own: false };
  }

  // 接口的容器条件不保证是精确匹配，这里再按容器清单逐个比对一次
  function matchOrders(list, code) {
    const target = code.toUpperCase();
    return list
      .filter((o) => String(o.pick_container || '').split(',').some((c) => c.trim().toUpperCase() === target))
      .sort((a, b) => Number(b.pick_end_time || 0) - Number(a.pick_end_time || 0));
  }

  // 播种方式。优先看列表页「自动播种」列的策略编码（auto_rebin_key），
  // 没指定策略时再看「拣选类型」列（picking_mode：1 先拣后分+人工播种，2 无需播种，3 先拣后分+自动播种）
  const REBIN_BY_PICKING_MODE = { 1: 'manual', 2: 'none', 3: 'auto' };
  const REBIN_TEXT = {
    auto: { zh: '机播', en: 'AUTO' },
    manual: { zh: '人播', en: 'MANUAL' },
    none: { zh: '无需播种', en: 'NO REBIN' },
    unknown: { zh: '播种方式未知', en: 'UNKNOWN' },
  };

  function rebinInfo(order) {
    const key = String(order.auto_rebin_key || '').trim();
    let kind;
    if (key) kind = /^manual/i.test(key) ? 'manual' : 'auto';
    else kind = REBIN_BY_PICKING_MODE[Number(order.picking_mode)] || 'unknown';
    // 机播时带上设备名，例如 AutoRebin_TG1152 -> TG1152
    const machine = kind === 'auto' ? key.replace(/^AutoRebin_/i, '') : '';
    const text = REBIN_TEXT[kind].zh + ' ' + REBIN_TEXT[kind].en + (machine ? '  ' + machine : '');
    return { kind, zh: REBIN_TEXT[kind].zh, machine, text };
  }

  // mergeTasks 非空表示这张单还在拣选中、等合流：标签不印拣选完成日期，改印「待合流」
  // mergeLoc 是查到的合流库位（{ loc, own }，loc 为空表示还没分配）；不传就不印库位这一栏
  function buildLabelData(containerCode, order, mergeTasks, mergeLoc) {
    const pendingMerge = Array.isArray(mergeTasks) && mergeTasks.length > 0;
    const endSec = Number(order.pick_end_time || 0);
    if (!order.pick_order_no || (!pendingMerge && !endSec)) return null;
    const tz = warehouseTz();
    return {
      pickOrderNo: String(order.pick_order_no),
      container: containerCode,
      rebin: rebinInfo(order),
      pendingMerge,
      mergeLoc: pendingMerge && mergeLoc ? { loc: String(mergeLoc.loc || ''), own: !!mergeLoc.own } : null,
      completed: pendingMerge ? null : fmtDateTime(endSec * 1000, tz),
      printed: fmtDateTime(Date.now(), tz),
      warehouse: stored('WAREHOUSE_NAME'),
    };
  }

  // ---------- Code 128 条码 ----------

  const C128 = (
    '11011001100 11001101100 11001100110 10010011000 10010001100 10001001100 10011001000 10011000100 10001100100 11001001000 ' +
    '11001000100 11000100100 10110011100 10011011100 10011001110 10111001100 10011101100 10011100110 11001110010 11001011100 ' +
    '11001001110 11011100100 11001110100 11101101110 11101001100 11100101100 11100100110 11101100100 11100110100 11100110010 ' +
    '11011011000 11011000110 11000110110 10100011000 10001011000 10001000110 10110001000 10001101000 10001100010 11010001000 ' +
    '11000101000 11000100010 10110111000 10110001110 10001101110 10111011000 10111000110 10001110110 11101110110 11010001110 ' +
    '11000101110 11011101000 11011100010 11011101110 11101011000 11101000110 11100010110 11101101000 11101100010 11100011010 ' +
    '11101111010 11001000010 11110001010 10100110000 10100001100 10010110000 10010000110 10000101100 10000100110 10110010000 ' +
    '10110000100 10011010000 10011000010 10000110100 10000110010 11000010010 11001010000 11110111010 11000010100 10001111010 ' +
    '10100111100 10010111100 10010011110 10111100100 10011110100 10011110010 11110100100 11110010100 11110010010 11011011110 ' +
    '11011110110 11110110110 10101111000 10100011110 10001011110 10111101000 10111100010 11110101000 11110100010 10111011110 ' +
    '10111101110 11101011110 11110101110 11010000100 11010010000 11010011100 1100011101011'
  ).split(' ');
  const START_B = 104, START_C = 105, TO_C = 99, TO_B = 100, STOP = 106;

  // 字母段用 B 码、够长的数字段用 C 码（两位数字一个符号），条码更短更好扫
  function encode128(text) {
    if (!/^[\x20-\x7e]+$/.test(text)) return null;
    const isDigit = (p) => { const c = text.charCodeAt(p); return c >= 48 && c <= 57; };
    const digitRun = (p) => { let n = 0; while (p + n < text.length && isDigit(p + n)) n++; return n; };
    const vals = [];
    let set = null;
    let i = 0;
    while (i < text.length) {
      let run = digitRun(i);
      if (set === 'C') {
        if (run >= 2) { vals.push(Number(text.substr(i, 2))); i += 2; continue; }
        vals.push(TO_B);
        set = 'B';
      }
      const need = (i === 0 || i + run === text.length) ? 4 : 6;
      if (run >= need) {
        if (run % 2 === 1 && set !== null) { vals.push(text.charCodeAt(i) - 32); i += 1; run -= 1; }
        vals.push(set === null ? START_C : TO_C);
        set = 'C';
        continue;
      }
      if (set === null) { vals.push(START_B); set = 'B'; }
      vals.push(text.charCodeAt(i) - 32);
      i += 1;
    }
    let sum = vals[0];
    for (let k = 1; k < vals.length; k++) sum += vals[k] * k;
    vals.push(sum % 103, STOP);
    return vals.map((v) => C128[v]).join('');
  }

  function barcodeSvg(doc, text, maxWidthIn, heightIn) {
    const modules = encode128(text);
    if (!modules) return null;
    const dpi = CONFIG.label.printerDpi;
    const dots = Math.max(2, Math.min(3, Math.floor((maxWidthIn * dpi) / modules.length)));
    const NS = 'http://www.w3.org/2000/svg';
    const svg = doc.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + modules.length + ' 1');
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.setAttribute('width', ((modules.length * dots) / dpi).toFixed(4) + 'in');
    svg.setAttribute('height', heightIn + 'in');
    svg.setAttribute('shape-rendering', 'crispEdges');
    let d = '';
    for (let x = 0; x < modules.length;) {
      if (modules[x] !== '1') { x++; continue; }
      let w = 1;
      while (modules[x + w] === '1') w++;
      d += 'M' + x + ' 0h' + w + 'v1h-' + w + 'z';
      x += w;
    }
    const path = doc.createElementNS(NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', '#000');
    svg.appendChild(path);
    return svg;
  }

  // ---------- 标签（4in x 6in，竖版） ----------

  const LABEL_PAD_IN = 0.18;
  const LABEL_CSS = [
    '@page { size: 4in 6in; margin: 0; }',
    'html, body { margin: 0; padding: 0; background: #fff; }',
    'body { font-family: Arial, "Microsoft YaHei", sans-serif; color: #000; }',
    '.lb { box-sizing: border-box; width: 4in; height: 5.9in; padding: 0.2in ' + LABEL_PAD_IN + 'in 0.1in; overflow: hidden;',
    '  display: flex; flex-direction: column; justify-content: space-between; }',
    // 播种方式横幅：机播黑底白字、人播白底粗框、无需播种细框，远看形状就能分开
    // 横幅高度固定，三种标签下面各栏的位置才一致
    '.rb { box-sizing: border-box; height: 0.62in; border: 3pt solid #000; padding: 0 0.08in; display: flex; align-items: center;',
    '  -webkit-print-color-adjust: exact; print-color-adjust: exact; }',
    '.rb.auto { background: #000; color: #fff; }',
    '.rb.none, .rb.unknown { border-width: 1pt; }',
    '.rbt { flex: 1; min-width: 0; text-align: center; font-weight: 700; line-height: 1.1; white-space: nowrap; overflow: hidden; }',
    '.cap { font-size: 11pt; font-weight: 700; letter-spacing: 0.03em; }',
    '.cap.fit { white-space: nowrap; overflow: hidden; }',
    // 合流库位一栏高度固定，库位号长短不同时下面各栏的位置不变
    '.loc { height: 0.78in; display: flex; align-items: center; }',
    '.loc .big { flex: 1; min-width: 0; }',
    '.big { font-weight: 700; line-height: 1.12; white-space: nowrap; overflow: hidden; }',
    '.bc { display: block; margin: 0.08in auto 0; }',
    '.rule { border-top: 2pt solid #000; }',
    '.time { font-size: 24pt; font-weight: 700; line-height: 1.1; }',
    '.foot { font-size: 8pt; white-space: nowrap; overflow: hidden; }',
  ].join('\n');

  function fitText(el, maxPt, minPt) {
    let size = maxPt;
    el.style.fontSize = size + 'pt';
    while (size > minPt && el.scrollWidth > el.clientWidth) {
      size -= 0.5;
      el.style.fontSize = size + 'pt';
    }
  }

  // 用可构造样式表 + DOM 接口搭标签，不依赖页面是否允许内联样式
  function renderLabel(doc, data) {
    const sheet = new doc.defaultView.CSSStyleSheet();
    sheet.replaceSync(LABEL_CSS);
    doc.adoptedStyleSheets = [sheet];
    const mk = (tag, cls, text) => {
      const e = doc.createElement(tag);
      if (cls) e.className = cls;
      if (text != null) e.textContent = text;
      return e;
    };
    const section = (...kids) => { const s = mk('div', 'sec'); kids.forEach((k) => k && s.appendChild(k)); return s; };

    const no = mk('div', 'big', data.pickOrderNo);
    const date = mk('div', 'big', data.pendingMerge ? '待合流' : data.completed.date);
    const lb = mk('div', 'lb');
    let bc = null;
    if (CONFIG.label.showBarcode) {
      bc = barcodeSvg(doc, data.pickOrderNo, 4 - LABEL_PAD_IN * 2, 0.95);
      if (bc) bc.setAttribute('class', 'bc');
    }
    const rb = mk('div', 'rb ' + data.rebin.kind);
    const rbText = mk('div', 'rbt', data.rebin.text);
    rb.appendChild(rbText);
    lb.appendChild(rb);
    lb.appendChild(section(mk('div', 'cap', 'PICK ORDER  拣选单'), no, bc));
    lb.appendChild(mk('div', 'rule'));
    let locCap = null;
    let loc = null;
    if (data.pendingMerge && data.mergeLoc) {
      const m = data.mergeLoc;
      // 库位不是这个容器自己的任务查到的，要在标签上说清楚
      locCap = mk('div', 'cap fit', 'MERGE LOCATION  合流库位' + (m.loc && !m.own ? ' · 同单其他容器所在' : ''));
      loc = mk('div', 'big', m.loc || '未分配 NOT ASSIGNED');
      const box = mk('div', 'loc');
      box.appendChild(loc);
      lb.appendChild(section(mk('div', 'cap', 'PICKING  拣选中 · PENDING MERGE'), date, locCap, box));
    } else if (data.pendingMerge) {
      lb.appendChild(section(mk('div', 'cap', 'PICKING  拣选中'), date, mk('div', 'time', 'PENDING MERGE')));
    } else {
      lb.appendChild(section(mk('div', 'cap', 'PICK COMPLETED  拣选完成'), date, mk('div', 'time', data.completed.time)));
    }
    let ct = null;
    if (CONFIG.label.showContainer) {
      ct = mk('div', 'big', data.container);
      lb.appendChild(mk('div', 'rule'));
      lb.appendChild(section(mk('div', 'cap', 'CONTAINER  拣选容器'), ct));
    }
    const footText = 'Printed ' + data.printed.date + ' ' + data.printed.time + (data.warehouse ? '  ·  ' + data.warehouse : '');
    lb.appendChild(mk('div', 'foot', footText));

    doc.body.textContent = '';
    doc.body.appendChild(lb);
    fitText(rbText, 34, 14);
    fitText(no, 30, 12);
    fitText(date, loc ? 40 : 60, 20);
    if (loc) {
      fitText(locCap, 11, 7);
      fitText(loc, 50, 16);
    }
    if (ct) fitText(ct, 48, 16);
  }

  // ---------- 打印 ----------

  function printLabel(data) {
    return new Promise((resolve) => {
      const frame = document.createElement('iframe');
      frame.setAttribute('aria-hidden', 'true');
      frame.tabIndex = -1;
      // 放到屏幕外但保留真实尺寸，标签里的字号自适应要靠它排版
      frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:4in;height:6in;border:0;';
      document.documentElement.appendChild(frame);
      setTimeout(() => {
        try {
          renderLabel(frame.contentDocument, data);
          frame.contentWindow.print(); // 非静默模式下会停在打印对话框，关掉后才往下走
        } finally {
          // 静默打印是异步出纸，晚一点再清掉
          setTimeout(() => frame.remove(), 60000);
          resolve();
        }
      }, 50);
    });
  }

  // ---------- 界面 ----------

  const UI_CSS = [
    ':host { all: initial; }',
    '* { box-sizing: border-box; font-family: "Segoe UI", "Microsoft YaHei", Arial, sans-serif; }',
    // 平时只露出一条窄边，鼠标移上去才整条滑出，不挡 WMS 表格右侧的操作列
    '.tab { position: fixed; right: 0; top: 42%; z-index: 2147483000; writing-mode: vertical-rl; padding: 14px 7px 14px 14px;',
    '  background: #165dff; color: #fff; font-size: 13px; letter-spacing: 2px; border-radius: 8px 0 0 8px;',
    '  cursor: pointer; user-select: none; transform: translateX(calc(100% - 10px)); transition: transform 0.15s; }',
    '.tab:hover { transform: none; }',
    '.ov { position: fixed; inset: 0; z-index: 2147483001; display: none; flex-direction: column; background: #f2f3f5; color: #1d2129; }',
    '.ov.on { display: flex; }',
    '.hd { display: flex; align-items: center; gap: 16px; padding: 14px 24px; background: #1d2129; color: #fff; }',
    '.ttl { font-size: 20px; font-weight: 600; }',
    '.ttl small { margin-left: 10px; font-size: 13px; font-weight: 400; opacity: 0.7; }',
    '.wh { margin-left: auto; font-size: 14px; opacity: 0.85; }',
    '.x { border: 1px solid rgba(255,255,255,0.5); background: transparent; color: #fff; font-size: 14px; padding: 7px 14px; border-radius: 6px; cursor: pointer; }',
    '.x:hover { background: rgba(255,255,255,0.12); }',
    '.bd { flex: 1; min-height: 0; display: flex; gap: 24px; padding: 24px; }',
    '.left { flex: 0 0 46%; display: flex; flex-direction: column; gap: 14px; min-width: 0; }',
    '.right { flex: 1; min-width: 0; display: flex; flex-direction: column; background: #fff; border-radius: 10px; padding: 16px 18px; }',
    '.lbl { font-size: 16px; font-weight: 600; }',
    '.in { width: 100%; font-size: 40px; font-weight: 700; padding: 16px 18px; border: 3px solid #1d2129; border-radius: 10px;',
    '  outline: none; text-transform: uppercase; background: #fff; color: #1d2129; }',
    '.in:focus { border-color: #165dff; box-shadow: 0 0 0 4px rgba(22,93,255,0.18); }',
    '.st { font-size: 22px; font-weight: 600; line-height: 1.4; padding: 18px 20px; border-radius: 10px; min-height: 96px; white-space: pre-line; overflow-wrap: anywhere; }',
    '.st.idle { background: #e5e6eb; color: #4e5969; }',
    '.st.loading { background: #e8f3ff; color: #165dff; }',
    '.st.ok { background: #e8ffea; color: #00761c; }',
    '.st.warn { background: #fff7e8; color: #b25e00; }',
    '.st.err { background: #ffece8; color: #c9190c; }',
    '.pick { display: none; flex-direction: column; gap: 8px; }',
    '.pick.on { display: flex; }',
    '.pick button { text-align: left; font-size: 17px; padding: 12px 14px; border: 2px solid #b25e00; border-radius: 8px; background: #fff; color: #1d2129; cursor: pointer; }',
    '.pick button:hover { background: #fff7e8; }',
    '.hint { font-size: 13px; color: #86909c; line-height: 1.6; }',
    '.hh { font-size: 16px; font-weight: 600; margin-bottom: 10px; }',
    '.tw { flex: 1; min-height: 0; overflow: auto; }',
    'table { width: 100%; border-collapse: collapse; font-size: 14px; }',
    'th, td { text-align: left; padding: 9px 8px; border-bottom: 1px solid #e5e6eb; white-space: nowrap; }',
    'th { position: sticky; top: 0; background: #fff; color: #86909c; font-weight: 500; }',
    'td.no { font-weight: 600; }',
    'td button { font-size: 13px; padding: 4px 10px; border: 1px solid #c9cdd4; border-radius: 5px; background: #fff; color: #1d2129; cursor: pointer; }',
    'td button:hover { border-color: #165dff; color: #165dff; }',
    '.empty { color: #86909c; font-size: 14px; padding: 18px 8px; }',
  ].join('\n');

  const host = document.createElement('div');
  host.id = 'ttp-pick-label-host';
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

  const tab = el('div', 'tab', '标签打印');
  tab.title = '拣选容器标签打印 / Pick container label';
  const ov = el('div', 'ov');
  const hd = el('div', 'hd');
  const ttl = el('div', 'ttl', '拣选容器标签打印');
  ttl.appendChild(el('small', '', 'Pick Container Label'));
  const whEl = el('div', 'wh');
  const closeBtn = el('button', 'x', '返回 WMS  ✕');
  hd.append(ttl, whEl, closeBtn);

  const input = el('input', 'in');
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.placeholder = 'PIC-0000';
  const st = el('div', 'st idle');
  const chooser = el('div', 'pick');
  const hint = el('div', 'hint', '扫码枪扫完自动回车即打印，也可以手输后按 Enter。\n已拣选的单直接打印；拣选中的单只有合流流入任务未完成时才打印，标签标「待合流」和合流库位。\nScan a pick container; the label prints automatically.');
  hint.style.whiteSpace = 'pre-line';
  const left = el('div', 'left');
  left.append(el('div', 'lbl', '扫描拣选容器号  Scan pick container'), input, st, chooser, hint);

  const histTitle = el('div', 'hh');
  const tableWrap = el('div', 'tw');
  const right = el('div', 'right');
  right.append(histTitle, tableWrap);
  const bd = el('div', 'bd');
  bd.append(left, right);
  ov.append(hd, bd);
  root.append(tab, ov);

  const history = [];

  function setStatus(kind, text) {
    st.className = 'st ' + kind;
    st.textContent = text;
  }

  function clearChooser() {
    chooser.textContent = '';
    chooser.classList.remove('on');
  }

  function renderHistory() {
    histTitle.textContent = '本次打印记录 Printed (' + history.length + ')';
    tableWrap.textContent = '';
    if (!history.length) {
      tableWrap.appendChild(el('div', 'empty', '还没有打印记录'));
      return;
    }
    const table = el('table');
    const head = el('tr');
    ['打印时间', '容器 Container', '拣选单号 Pick order', '播种 Rebin', '拣选完成 Completed', ''].forEach((t) => head.appendChild(el('th', '', t)));
    table.appendChild(head);
    history.forEach((h) => {
      const tr = el('tr');
      tr.appendChild(el('td', '', h.printed.time));
      tr.appendChild(el('td', '', h.container));
      tr.appendChild(el('td', 'no', h.pickOrderNo));
      tr.appendChild(el('td', 'no', h.rebin.zh + (h.rebin.machine ? ' ' + h.rebin.machine : '')));
      tr.appendChild(el('td', h.pendingMerge ? 'no' : '', h.pendingMerge ? '待合流' + (h.mergeLoc ? ' · ' + mergeLocText(h.mergeLoc) : '') : h.completed.date + ' ' + h.completed.time));
      const td = el('td');
      const again = el('button', '', '重打 Reprint');
      again.addEventListener('click', () => {
        const data = Object.assign({}, h, { printed: fmtDateTime(Date.now(), warehouseTz()) });
        api.print(data).then(() => {
          setStatus('ok', '已重打 Reprinted\n' + data.pickOrderNo + '  ·  ' + data.container);
          input.focus();
        });
      });
      td.appendChild(again);
      tr.appendChild(td);
      table.appendChild(tr);
    });
    tableWrap.appendChild(table);
  }

  let audio = null;
  function beep(ok) {
    try {
      audio = audio || new (window.AudioContext || window.webkitAudioContext)();
      const osc = audio.createOscillator();
      const gain = audio.createGain();
      osc.type = 'square';
      osc.frequency.value = ok ? 1200 : 260;
      gain.gain.value = 0.08;
      osc.connect(gain);
      gain.connect(audio.destination);
      osc.start();
      osc.stop(audio.currentTime + (ok ? 0.09 : 0.45));
    } catch (e) { /* 没有声音不影响打印 */ }
  }

  function explain(err) {
    switch (err && err.code) {
      case 'NO_WAREHOUSE': return '读不到当前仓库，请先在 WMS 里选好仓库再刷新页面\nWarehouse not selected';
      case 'HTTP': return 'WMS 接口返回 ' + err.detail + '，登录可能已失效，请重新登录后刷新页面\nPlease log in to WMS again';
      case 'PARSE': return 'WMS 没有返回数据，登录可能已失效，请重新登录后刷新页面\nPlease log in to WMS again';
      case 'API': return 'WMS 报错 WMS error：' + err.detail;
      case 'TIMEOUT': return 'WMS 查询超时，请重扫一次\nTimed out, scan again';
      case 'NETWORK': return '网络不通，请检查后重扫\nNetwork error, scan again';
      default: return '出错了 Error：' + (err && err.message ? err.message : String(err));
    }
  }

  // 面板上显示合流库位的写法
  function mergeLocText(m) {
    if (!m.loc) return '库位未分配';
    return m.loc + (m.own ? '' : '（同单其他容器所在）');
  }

  async function printOrder(code, order, mergeTasks, mergeLoc) {
    const data = buildLabelData(code, order, mergeTasks, mergeLoc);
    if (!data) {
      setStatus('err', '拣选单 ' + (order.pick_order_no || '') + ' 没有拣选完成时间，未打印\nNo pick completion time, not printed');
      beep(false);
      return;
    }
    await api.print(data);
    history.unshift(data);
    if (history.length > CONFIG.historyMax) history.length = CONFIG.historyMax;
    renderHistory();
    const stateLine = data.pendingMerge
      ? '待合流 PENDING MERGE（拣选中，合流流入未完成 ' + mergeTasks.length + ' 个任务）'
      : '拣选完成 ' + data.completed.date + ' ' + data.completed.time;
    const locLine = data.mergeLoc ? '\n合流库位 Merge location：' + mergeLocText(data.mergeLoc) : '';
    setStatus('ok', '已发送打印 Sent to printer\n' + data.rebin.text + '\n' + data.pickOrderNo + '\n' + stateLine + '  ·  ' + data.container + locLine);
    beep(true);
  }

  // 已拣选直接打；拣选中要先看有没有未完成的合流流入任务，有才打（标「待合流」）
  async function handleOrder(code, order) {
    if (Number(order.pick_order_status) !== STATUS_PICKING) return printOrder(code, order);
    setStatus('loading', '拣选中，正在查合流流入任务 Checking merge-in…  ' + order.pick_order_no);
    const tasks = await api.queryMergeIn(order.pick_order_no);
    if (!tasks.length) {
      setStatus('warn', '拣选单 ' + order.pick_order_no + ' 还在拣选中，没有未完成的合流流入任务，未打印\nStill picking, no pending merge-in, not printed');
      beep(false);
      return;
    }
    let mergeLoc;
    if (CONFIG.mergeLoc.enabled) {
      setStatus('loading', '待合流，正在查合流库位 Looking up merge location…  ' + order.pick_order_no);
      try {
        mergeLoc = await findMergeLoc(code, order.pick_order_no, tasks);
      } catch (err) {
        err.where = '查合流库位时出错，未打印 Merge location lookup failed, not printed';
        throw err;
      }
    }
    return printOrder(code, order, tasks, mergeLoc);
  }

  function showError(err) {
    setStatus('err', (err && err.where ? err.where + '\n' : '') + explain(err));
    beep(false);
  }

  async function processScan(code) {
    clearChooser();
    setStatus('loading', '查询中 Looking up…  ' + code);
    try {
      const hits = matchOrders(await api.query(code), code);
      if (!hits.length) {
        setStatus('err', '没有找到容器 ' + code + ' 拣选中或拣选完成的拣选单\nNo picking / picked order found for this container');
        beep(false);
        return;
      }
      if (hits.length > 1) {
        // 同一容器挂着多张单时不替人做主，停下来让人点
        setStatus('warn', '容器 ' + code + ' 有 ' + hits.length + ' 张拣选单，请点选要打印的一张\nMultiple orders found, pick one');
        hits.forEach((o) => {
          const picking = Number(o.pick_order_status) === STATUS_PICKING;
          const t = !picking && Number(o.pick_end_time) ? fmtDateTime(Number(o.pick_end_time) * 1000, warehouseTz()) : null;
          const state = picking ? '拣选中' : (t ? '拣选完成 ' + t.date + ' ' + t.time : '');
          const btn = el('button', '', o.pick_order_no + '   ·   ' + rebinInfo(o).zh + (state ? '   ·   ' + state : ''));
          btn.addEventListener('click', () => { clearChooser(); handleOrder(code, o).catch(showError).then(() => input.focus()); });
          chooser.appendChild(btn);
        });
        chooser.classList.add('on');
        beep(false);
        return;
      }
      await handleOrder(code, hits[0]);
    } catch (err) {
      showError(err);
    }
  }

  const queue = [];
  let running = false;
  let lastScan = { code: '', at: 0 };

  async function pump() {
    if (running) return;
    running = true;
    while (queue.length) await processScan(queue.shift());
    running = false;
    if (ov.classList.contains('on')) input.focus();
  }

  function scan(raw) {
    const code = String(raw || '').trim().toUpperCase();
    if (!code) return;
    const now = Date.now();
    if (code === lastScan.code && now - lastScan.at < CONFIG.duplicateScanMs) {
      setStatus('warn', '重复扫描已忽略 Duplicate scan ignored\n' + code);
      return;
    }
    lastScan = { code, at: now };
    queue.push(code);
    pump();
  }

  function open() {
    ov.classList.add('on');
    whEl.textContent = stored('WAREHOUSE_NAME');
    try { localStorage.setItem(OPEN_KEY, '1'); } catch (e) { /* 记不住开关状态不影响使用 */ }
    setTimeout(() => input.focus(), 0);
  }

  function close() {
    ov.classList.remove('on');
    try { localStorage.removeItem(OPEN_KEY); } catch (e) { /* 同上 */ }
  }

  tab.addEventListener('click', open);
  closeBtn.addEventListener('click', close);
  input.addEventListener('keydown', (ev) => {
    if (ev.key !== 'Enter') return;
    ev.preventDefault();
    const value = input.value;
    input.value = '';
    scan(value);
  });
  // 面板开着时光标始终留在扫码框，扫码枪随时可扫
  input.addEventListener('blur', () => {
    setTimeout(() => { if (ov.classList.contains('on')) input.focus(); }, 120);
  });

  const api = {
    CONFIG,
    query: queryPickOrders,
    queryMergeIn,
    queryMergeInDone,
    queryTaskDetail,
    print: printLabel,
    renderLabel,
    buildLabelData,
    encode128,
    scan,
    open,
    close,
  };
  window.__ttpPickLabel = api;

  // 挂在 <html> 下而不是 <body> 里，页面框架重绘 body 时不会被带走
  document.documentElement.appendChild(host);
  setStatus('idle', '等待扫描 Ready');
  renderHistory();

  let remembered = false;
  try { remembered = localStorage.getItem(OPEN_KEY) === '1'; } catch (e) { /* 同上 */ }
  if (location.hash === OPEN_HASH || remembered) open();
})();
