// ==UserScript==
// @name         TTP WMS 扫面单补拣
// @namespace    yqn.ttp.repick
// @version      1.1.1
// @description  在 TikTok WMS 页面内连续扫面单，按面单对应出库单的货品和数量推荐补拣储位（先看 YQN 简易异常中心的格口，再看 WMS 储位），确认后按库区、储位合并导出 Excel 拣选单（只查询，不改 WMS 和异常中心里任何数据）
// @homepageURL  https://github.com/yeyuancheng1206-png/TT-dashboardscripts
// @updateURL    https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-repick.user.js
// @downloadURL  https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-repick.user.js
// @match        https://wms-ttp.tiktokw.us/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      wms.yqn.com
// @noframes
// ==/UserScript==

(function () {
  'use strict';
  const IN_PAGE = typeof window !== 'undefined' && typeof document !== 'undefined';
  // 申请了油猴权限以后，页面真正的 window 是 unsafeWindow。WMS 的签名组件挂在页面自己的 XMLHttpRequest 上，所以取数必须用 PAGE 上的那个
  const PAGE = IN_PAGE ? ((typeof unsafeWindow !== 'undefined' && unsafeWindow) || window) : null;
  if (IN_PAGE && PAGE.__ttpRepick) return;
  const gmXhr = typeof GM_xmlhttpRequest === 'function' ? GM_xmlhttpRequest : null;

  const CONFIG = {
    outbound: {
      // 报表 → 出库分析 的出库单列表，按面单号查。返回的面单号是打码的（只露后 5 位），所以一次只查一张
      apiPath: '/api/v1/supply_chain_wms/pc/report/list_outbound_order',
      pageSize: 20,
    },
    inventory: {
      // 库存查询 →「明细库存」页签：一个批次一行，同一个库位可能有好几行
      apiPath: '/api/v1/supply_chain_wms/pc/base/inventory/list_inventory',
      batchSize: 20, // 一次查多少个货品编码
      pageSize: 100,
      fallbackPageSize: 20, // 接口不认上面的每页条数时，退回页面自己用的 20
      maxPages: 60, // 一批货品最多翻多少页
    },
    // 推荐范围。数字的含义见下面的字典
    rule: {
      zoneTypes: [1, 3], // 库区类型：存储区、拣选区
      inventoryStatus: [1], // 库存状态：正常
      inventoryType: [1], // 库存类型：良品
    },
    // YQN 临时工具「简易异常中心」（墙、格口）：补拣前先看这里有没有这个货，有的优先从格口拿
    ec: {
      origin: 'https://wms.yqn.com',
      // 用的是那个页面翻墙的接口：只查，不留记录。同一处还有一个扫码用的接口，每调一次会留一条扫码记录，这里不用它
      apiPath: '/dt/api/temporary-tools/v1/mobile/locations',
      warehouses: { '7542187927317874487': 'CPE' }, // WMS 仓库编码 → 异常中心的仓库码。没列在这里的仓库不查异常中心
      zoneName: '异常中心', // 拣选单「库区」一栏写它加墙编号
      parallel: 4, // 同时发几个请求
      maxPages: 30, // 一个码最多翻多少面墙（一页一面墙）
      timeoutMs: 20000,
    },
    gapMs: 300, // 两次请求之间的间隔
    timeoutMs: 30000,
    bizType: 'FBT',
    fallbackCountry: 'US',
    fallbackTimeZone: 'America/New_York',
    storeKey: 'ttpRepickBatch', // 扫过的面单存在页面的 localStorage 里，刷新页面不丢
  };

  // ---------- 字典（取自 WMS 页面自带的字典）----------

  const OB_STATUS = { 100: '已创建', 105: '分配中', 200: '已分配', 201: '分配失败', 250: '预处理完成', 275: '汇总中', 300: '待拣选', 301: '拣选中', 302: '已拣选', 400: '已复核', 450: '已称重', 500: '已出库', 600: '已取消' };
  const ZONE_TYPE = { 1: '存储区', 2: '暂存区', 3: '拣选区', 4: '集货区', 16: '越库区', 17: '报废品区', 18: '报废交接区', 19: '退供交接区', 30: '补拣异常存储区' };
  const INV_STATUS = { 1: '正常', 2: '质检', 3: '冻结', 4: '不可售' };
  const INV_TYPE = { 1: '良品', 2: '残品', 3: '待质检', 4: '质检不通过' };

  // ---------- 纯计算（不碰页面，可离线测）----------

  const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
  // 库区、库位按「数字当数字」排：24-2 在 24-10 前面
  const cmpCode = (a, b) => String(a).localeCompare(String(b), 'en', { numeric: true, sensitivity: 'base' });

  function fail(code, detail) {
    const err = new Error(code);
    err.code = code;
    err.detail = detail || '';
    return err;
  }

  function tzParts(tz, sec) {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const out = {};
    fmt.formatToParts(new Date(sec * 1000)).forEach((p) => { if (p.type !== 'literal') out[p.type] = p.value; });
    return out;
  }

  function fmtTime(sec, tz) {
    if (!sec) return '';
    const p = tzParts(tz, sec);
    return p.year + '-' + p.month + '-' + p.day + ' ' + p.hour + ':' + p.minute + ':' + p.second;
  }

  // 扫码枪一次扫一个；也可以粘贴一串，用空格、换行、逗号分开
  function parseScanText(text) {
    return String(text == null ? '' : text).split(/[\s,;，；]+/).map((s) => s.trim()).filter(Boolean);
  }

  // 接口返回的面单号只露后几位，前面是 *。露出来的那几位要和扫的对得上
  function maskMatches(masked, scanned) {
    const m = String(masked || '');
    const s = String(scanned || '');
    if (!m) return true;
    const tail = m.replace(/^\*+/, '');
    if (tail === m) return m.toUpperCase() === s.toUpperCase();
    if (tail.indexOf('*') >= 0) return true; // 打码方式和预期不一样，就不拿它判断
    return s.toUpperCase().endsWith(tail.toUpperCase());
  }

  function parseOrder(row) {
    const items = new Map();
    (row.item_detail || []).forEach((d) => {
      const code = String(d.item_code || '');
      const qty = num(d.item_qty); // 订单数量（不用 actual_qty）
      if (!code || qty <= 0) return;
      const cur = items.get(code);
      if (cur) cur.qty += qty; // 同一张出库单里同一个货品分了几行的，合起来
      else items.set(code, { code, name: String(d.item_name || ''), qty, barcodes: (d.barcodes || []).map(String) });
    });
    return {
      orderNo: String(row.outbound_order_no || ''),
      status: row.outbound_order_status,
      ownerName: String(row.owner_name || ''),
      pickOrderNo: String(row.pick_order_no || ''),
      maskedNo: String(row.tracking_no || ''),
      items: Array.from(items.values()),
    };
  }

  // 一张面单查回来的结果 → 查到 / 查不到
  function interpretScan(no, rows) {
    const all = (rows || []).map(parseOrder).filter((o) => o.orderNo);
    if (!all.length) return { status: 'notfound', orders: [], notes: [] };
    const matched = all.filter((o) => maskMatches(o.maskedNo, no));
    const orders = matched.length ? matched : all;
    const notes = [];
    if (!matched.length) notes.push('返回的面单尾号和扫的对不上');
    if (orders.length > 1) notes.push('对应 ' + orders.length + ' 张出库单');
    if (!orders.some((o) => o.items.length)) notes.push('出库单没有货品明细');
    return { status: 'ok', orders, notes };
  }

  // 两张面单查出同一张出库单时，后扫的那张不重复计数。按扫描顺序重新判一遍（删面单后也用它）
  function reconcile(scans) {
    const known = new Map();
    scans.forEach((s) => {
      if (s.status !== 'ok' && s.status !== 'duporder') return;
      const dup = s.orders.map((o) => known.get(o.orderNo)).find(Boolean);
      if (dup) { s.status = 'duporder'; s.dupOf = dup; return; }
      s.status = 'ok';
      s.dupOf = '';
      s.orders.forEach((o) => known.set(o.orderNo, s.no));
    });
    return scans;
  }

  // 所有查到的面单 → 每个货品要拣多少、分别是哪几张面单要的（按扫描顺序）
  function buildDemand(scans) {
    const map = new Map();
    let seq = 0;
    scans.forEach((s) => {
      if (s.status !== 'ok') return;
      s.orders.forEach((o) => o.items.forEach((it) => {
        let d = map.get(it.code);
        if (!d) { d = { code: it.code, name: it.name, barcodes: it.barcodes.slice(), owner: o.ownerName, qty: 0, lines: [] }; map.set(it.code, d); }
        d.qty += it.qty;
        d.lines.push({ seq: seq++, no: s.no, orderNo: o.orderNo, status: o.status, owner: o.ownerName, qty: it.qty });
      }));
    });
    return map;
  }

  // 一行库存不在推荐范围内的原因；在范围内返回空
  function outsideReason(r, rule) {
    if (rule.zoneTypes.indexOf(Number(r.inventory_zone_type)) < 0) return ZONE_TYPE[r.inventory_zone_type] || ('库区类型 ' + r.inventory_zone_type);
    if (rule.inventoryStatus.indexOf(Number(r.inventory_status)) < 0) return '库存状态' + (INV_STATUS[r.inventory_status] || r.inventory_status);
    if (rule.inventoryType.indexOf(Number(r.inventory_type)) < 0) return INV_TYPE[r.inventory_type] || ('库存类型 ' + r.inventory_type);
    return '';
  }

  // 推荐顺序：有占用库存的储位在前；都有或都没有时，可用多的在前；再相同按库位号
  function candidateOrder(a, b) {
    return (b.occupied > 0) - (a.occupied > 0) || b.available - a.available || cmpCode(a.loc, b.loc);
  }

  // 库存明细 → 每个货品的候选储位（同一个库位的几行加总，只留可用大于 0 的）
  function buildCandidates(invRows, rule) {
    const out = new Map();
    (invRows || []).forEach((r) => {
      const code = String(r.item_code || '');
      if (!code) return;
      let e = out.get(code);
      if (!e) { e = { byLoc: new Map(), outside: new Map(), rows: 0, barcode: '', name: '', owner: '' }; out.set(code, e); }
      e.rows++;
      if (!e.barcode && r.barcode) e.barcode = String(r.barcode);
      if (!e.name && r.item_name) e.name = String(r.item_name);
      if (!e.owner && r.owner_name) e.owner = String(r.owner_name);
      const avail = num(r.available_qty);
      const reason = outsideReason(r, rule);
      if (reason) {
        if (avail > 0) e.outside.set(reason, (e.outside.get(reason) || 0) + avail);
        return;
      }
      const loc = String(r.inventory_location_code || '');
      if (!loc) return;
      let c = e.byLoc.get(loc);
      if (!c) { c = { loc, zone: String(r.inventory_zone_code || ''), zoneType: r.inventory_zone_type, available: 0, occupied: 0, total: 0 }; e.byLoc.set(loc, c); }
      c.available += avail;
      c.occupied += num(r.occupied_qty);
      c.total += num(r.total_qty);
    });
    out.forEach((e) => {
      e.list = Array.from(e.byLoc.values()).filter((c) => c.available > 0).sort(candidateOrder);
      delete e.byLoc;
    });
    return out;
  }

  // 按顺序从候选储位里取货，一个不够就拆到下一个。
  // pref.order：操作人在下拉框里选过的储位，排在最前；pref.excluded：操作人点了「不用」的储位
  function allocate(qty, list, pref) {
    const excluded = (pref && pref.excluded) || new Set();
    const byLoc = new Map(list.map((c) => [c.loc, c]));
    const order = [];
    const seen = new Set();
    ((pref && pref.order) || []).concat(list.map((c) => c.loc)).forEach((loc) => {
      if (seen.has(loc) || excluded.has(loc) || !byLoc.has(loc)) return;
      seen.add(loc);
      order.push(byLoc.get(loc));
    });
    let need = qty;
    const lines = [];
    for (let i = 0; i < order.length && need > 0; i++) {
      const c = order[i];
      const take = Math.min(need, c.available);
      if (take <= 0) continue;
      lines.push({ loc: c.loc, zone: c.zone, zoneType: c.zoneType, qty: take, available: c.available, occupied: c.occupied, ec: !!c.ec });
      need -= take;
    }
    return { lines, shortage: need };
  }

  // ---------- 异常中心（YQN 临时工具「简易异常中心」）----------

  // 一个货品拿哪些码去异常中心查：出库单和 WMS 库存里登记的条码，加上货品编码本身。
  // 异常中心入库时扫的是货上的码，可能是其中任何一个，所以每个都查
  function ecCodes(itemCode, barcodeLists) {
    const out = [];
    const seen = new Set();
    const add = (v) => {
      const s = String(v == null ? '' : v).trim();
      const k = s.toUpperCase();
      if (!s || seen.has(k)) return;
      seen.add(k);
      out.push(s);
    };
    (barcodeLists || []).forEach((list) => String(list == null ? '' : list).split(',').forEach(add));
    add(itemCode);
    return out;
  }

  function ecCodesOf(d, cands) {
    const e = cands.get(d.code);
    return ecCodes(d.code, (d.barcodes || []).concat(e && e.barcode ? [e.barcode] : []));
  }

  // 异常中心返回的一页 → 这个码在哪些格口有货、各几件。一页是一面墙
  function parseEcPage(data) {
    const d = data || {};
    const sku = String(d['SKU码'] || '');
    const hits = [];
    (d['记录'] || []).forEach((r) => {
      const qty = num(r['数量']);
      const slot = String(r['格口码'] || '');
      if (qty <= 0 || !slot) return;
      hits.push({ wall: String(r['墙编号'] || ''), slot, sku: String(r['SKU码'] || sku), qty });
    });
    return { hits, pages: Math.max(1, num(d['总页数'])) };
  }

  // 把一批码挨个拿去异常中心查，墙多的翻页查完。post(body) 由外面传进来，离线测时换成假的。
  // 返回 码 → 命中的格口。任何一个码查失败就整个算失败：不拿查了一半的结果去推荐
  async function collectEc(post, codes, whCode, cfg, onProgress) {
    const byCode = new Map();
    let calls = 0;
    let done = 0;
    let next = 0;
    let failed = false;
    const one = async (code) => {
      const hits = new Map();
      let pages = 1;
      for (let page = 1; page <= pages; page++) {
        if (page > cfg.maxPages) throw fail('EC_TOO_MANY_PAGES', String(cfg.maxPages));
        const body = { '仓库码': whCode, 'SKU码': code };
        if (page > 1) body['页码'] = page;
        calls++;
        const res = parseEcPage(await post(body));
        pages = res.pages;
        // 同一个格口上的同一个 SKU 在几页里重复出现的只算一次
        res.hits.forEach((h) => hits.set(h.wall + '|' + h.slot + '|' + h.sku.toUpperCase(), h));
      }
      byCode.set(code, Array.from(hits.values()));
      done++;
      if (onProgress) onProgress(done, codes.length, calls);
    };
    const worker = async () => {
      while (!failed && next < codes.length) {
        try { await one(codes[next++]); } catch (err) { failed = true; throw err; }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(cfg.parallel || 1, codes.length)) }, worker));
    return { byCode, calls };
  }

  // 一个货品在异常中心的候选格口。它可能用了好几个码去查，同一个格口上的同一个 SKU 只算一次；数量多的格口在前
  function ecCandidates(codes, byCode, zoneName) {
    const seen = new Set();
    const bySlot = new Map();
    codes.forEach((code) => (byCode.get(code) || []).forEach((h) => {
      const k = h.wall + '|' + h.slot + '|' + h.sku.toUpperCase();
      if (seen.has(k)) return;
      seen.add(k);
      const key = h.wall + '|' + h.slot;
      let c = bySlot.get(key);
      if (!c) { c = { loc: h.slot, zone: zoneName + (h.wall ? ' ' + h.wall : ''), zoneType: 'ec', ec: true, available: 0, occupied: 0, total: 0 }; bySlot.set(key, c); }
      c.available += h.qty;
      c.total += h.qty;
    }));
    return Array.from(bySlot.values()).sort((a, b) => b.available - a.available || cmpCode(a.zone, b.zone) || cmpCode(a.loc, b.loc));
  }

  // 把异常中心的格口排到每个货品候选储位的最前面（WMS 里一行库存都没有的货品也补上）
  function addEcCandidates(cands, demand, byCode, zoneName) {
    demand.forEach((d) => {
      let e = cands.get(d.code);
      if (!e) { e = { list: [], outside: new Map(), rows: 0, barcode: '', name: '', owner: '' }; cands.set(d.code, e); }
      const wms = e.list.filter((c) => !c.ec);
      const taken = new Set(wms.map((c) => c.loc));
      const ec = ecCandidates(ecCodesOf(d, cands), byCode, zoneName);
      // 格口码万一和 WMS 的库位号一模一样，加个记号分开
      ec.forEach((c) => { if (taken.has(c.loc)) c.loc += '（异常中心）'; });
      e.ecQty = ec.reduce((s, c) => s + c.available, 0);
      e.list = ec.concat(wms);
    });
    return cands;
  }

  function outsideText(map) {
    return Array.from(map.entries()).map((e) => e[0] + ' ' + e[1] + ' 件').join('；');
  }

  function buildPlans(demand, cands, prefs) {
    const plans = [];
    demand.forEach((d) => {
      const e = cands.get(d.code) || { list: [], outside: new Map(), rows: 0, barcode: '', name: '', owner: '' };
      const pref = prefs && prefs.get(d.code);
      const a = allocate(d.qty, e.list, pref);
      const excludedAvail = pref && pref.excluded ? e.list.filter((c) => pref.excluded.has(c.loc)).reduce((s, c) => s + c.available, 0) : 0;
      let reason = '';
      if (a.shortage > 0) {
        if (!e.rows && !e.list.length) reason = '没有任何库存记录';
        else if (!e.list.length) reason = '推荐范围内没有可用库存';
        else if (excludedAvail > 0) reason = '排除了储位后可用库存不够';
        else reason = '可用库存不够';
      }
      plans.push({
        code: d.code, name: d.name || e.name, barcode: e.barcode || d.barcodes.join(','), owner: e.owner || d.owner,
        qty: d.qty, demandLines: d.lines, waybills: new Set(d.lines.map((l) => l.no)).size,
        lines: a.lines, shortage: a.shortage, reason, candidates: e.list, outside: outsideText(e.outside), ecQty: e.ecQty || 0,
        customized: !!(pref && ((pref.order && pref.order.length) || (pref.excluded && pref.excluded.size))),
      });
    });
    // 缺货的排最前面，其余先异常中心、再按第一个储位的库区、库位排，和拣货走的顺序一致
    const fromEc = (p) => (p.lines[0] && p.lines[0].ec ? 1 : 0);
    plans.sort((a, b) => (b.shortage > 0) - (a.shortage > 0) || fromEc(b) - fromEc(a) ||
      cmpCode(a.lines[0] ? a.lines[0].zone : '', b.lines[0] ? b.lines[0].zone : '') ||
      cmpCode(a.lines[0] ? a.lines[0].loc : '', b.lines[0] ? b.lines[0].loc : '') || cmpCode(a.code, b.code));
    return plans;
  }

  // 一个货品从各储位拣到的数量，按扫描顺序分给要它的面单；不够的记成缺货
  function distribute(plan) {
    const out = [];
    let li = 0;
    let left = plan.lines.length ? plan.lines[0].qty : 0;
    plan.demandLines.forEach((d) => {
      let need = d.qty;
      let first = true;
      while (need > 0 && li < plan.lines.length) {
        if (left <= 0) {
          li++;
          left = li < plan.lines.length ? plan.lines[li].qty : 0;
          continue;
        }
        const take = Math.min(need, left);
        out.push({ seq: d.seq, no: d.no, orderNo: d.orderNo, orderQty: first ? d.qty : null, zone: plan.lines[li].zone, loc: plan.lines[li].loc, qty: take, short: 0 });
        first = false;
        need -= take;
        left -= take;
      }
      if (need > 0) out.push({ seq: d.seq, no: d.no, orderNo: d.orderNo, orderQty: first ? d.qty : null, zone: '', loc: '', qty: 0, short: need });
    });
    return out;
  }

  // 拣选单：一个储位上的一个货品一行，异常中心的格口排在前面，其余按库区、库位排
  function pickRows(plans) {
    const rows = [];
    plans.forEach((p) => {
      const dist = distribute(p);
      p.lines.forEach((l) => {
        const nos = new Set(dist.filter((x) => x.loc === l.loc && x.qty > 0).map((x) => x.no));
        rows.push({ zone: l.zone, loc: l.loc, code: p.code, barcode: p.barcode, name: p.name, owner: p.owner, qty: l.qty, waybills: nos.size, ec: !!l.ec });
      });
    });
    rows.sort((a, b) => (b.ec ? 1 : 0) - (a.ec ? 1 : 0) || cmpCode(a.zone, b.zone) || cmpCode(a.loc, b.loc) || cmpCode(a.code, b.code));
    return rows;
  }

  function summarize(scans, plans) {
    const ok = scans.filter((s) => s.status === 'ok');
    const rows = pickRows(plans);
    return {
      scanned: scans.length,
      ok: ok.length,
      orders: ok.reduce((n, s) => n + s.orders.length, 0),
      problems: scans.filter((s) => s.status !== 'ok' && s.status !== 'pending' && s.status !== 'querying').length,
      items: plans.length,
      qty: plans.reduce((n, p) => n + p.qty, 0),
      allocated: plans.reduce((n, p) => n + p.qty - p.shortage, 0),
      shortage: plans.reduce((n, p) => n + p.shortage, 0),
      shortItems: plans.filter((p) => p.shortage > 0).length,
      pickLines: rows.length,
      locations: new Set(rows.map((r) => r.loc)).size,
      ecQty: rows.reduce((n, r) => n + (r.ec ? r.qty : 0), 0),
      ecItems: plans.filter((p) => p.lines.some((l) => l.ec)).length,
    };
  }

  const SCAN_NOTE = { notfound: '查不到出库单', error: '查询失败', pending: '还没查', querying: '查询中' };

  function ruleText(rule, withEc) {
    return (withEc ? '异常中心的格口里有这个货的，先从格口拿，拿到格口里的数量为止，不够的再从 WMS 储位拿。WMS 储位：' : '') +
      '库区类型=' + rule.zoneTypes.map((t) => ZONE_TYPE[t] || t).join('、') + '；库存状态=' + rule.inventoryStatus.map((t) => INV_STATUS[t] || t).join('、') +
      '；库存类型=' + rule.inventoryType.map((t) => INV_TYPE[t] || t).join('、') + '；可用库存大于 0。有占用库存的储位优先，其次可用多的优先，一个储位不够自动拆到下一个';
  }

  // 异常中心这一次查得怎么样，写在界面和 Excel 的「说明」里
  function ecText(ec, sum, tz) {
    if (!ec || ec.state === 'off') return '没有查' + (ec && ec.reason ? '（' + ec.reason + '）' : '');
    if (ec.state === 'failed') return '没查成：' + ec.reason + '。本表没有包含异常中心的格口';
    return '已查（' + fmtTime(ec.asOf, tz) + '）：' + sum.ecItems + ' 种货品从异常中心的格口拣，共 ' + sum.ecQty + ' 件。这些行的库区写的是「异常中心 + 墙编号」，库位是格口码。本工具只查询，没有在异常中心扣库存';
  }

  // 导出的四张表。cols 里 n=true 的列按数字写，其余按文字写（货品编码、面单号都很长，按数字会变成科学计数）
  function buildSheets(ctx) {
    const plans = ctx.plans;
    const planOf = new Map(plans.map((p) => [p.code, p]));
    const sum = summarize(ctx.scans, plans);

    const pick = pickRows(plans).map((r, i) => [i + 1, r.zone, r.loc, r.code, r.barcode, r.name, r.qty, r.owner, r.waybills]);

    const byNo = new Map();
    plans.forEach((p) => distribute(p).forEach((x) => {
      if (!byNo.has(x.no)) byNo.set(x.no, []);
      byNo.get(x.no).push({ x, p });
    }));
    const detail = [];
    ctx.scans.forEach((s, i) => {
      if (s.status !== 'ok') {
        const note = s.status === 'duporder' ? '和面单 ' + s.dupOf + ' 是同一张出库单，没有重复计入' : (SCAN_NOTE[s.status] || s.status) + (s.error ? '：' + s.error : '');
        const o = s.orders && s.orders[0];
        detail.push([i + 1, s.no, o ? o.orderNo : '', o ? (OB_STATUS[o.status] || String(o.status)) : '', o ? o.ownerName : '', '', '', '', null, '', '', null, null, note]);
        return;
      }
      const orderOf = new Map(s.orders.map((o) => [o.orderNo, o]));
      const list = (byNo.get(s.no) || []).slice().sort((a, b) => a.x.seq - b.x.seq);
      if (!list.length) {
        const o = s.orders[0];
        detail.push([i + 1, s.no, o.orderNo, OB_STATUS[o.status] || String(o.status), o.ownerName, '', '', '', null, '', '', null, null, '出库单没有货品明细']);
        return;
      }
      list.forEach((e) => {
        const o = orderOf.get(e.x.orderNo) || s.orders[0];
        detail.push([i + 1, s.no, e.x.orderNo, OB_STATUS[o.status] || String(o.status), o.ownerName, e.p.code, e.p.barcode, e.p.name,
          e.x.orderQty, e.x.zone, e.x.loc, e.x.qty || null, e.x.short || null, (s.notes || []).join('；')]);
      });
    });

    const short = plans.filter((p) => p.shortage > 0).map((p, i) => {
      const nos = Array.from(new Set(distribute(p).filter((x) => x.short > 0).map((x) => x.no)));
      return [i + 1, p.code, p.barcode, p.name, p.owner, p.qty, p.qty - p.shortage, p.shortage, p.reason, p.outside, nos.join(', ')];
    });

    const info = [
      ['生成时间', fmtTime(ctx.nowSec, ctx.tz)],
      ['仓库', ctx.whName || ''],
      ['库存查询时间', fmtTime(ctx.invAsOf, ctx.tz)],
      ['异常中心', ecText(ctx.ec, sum, ctx.tz)],
      ['扫的面单', sum.scanned + ' 张，其中查到出库单并计入的 ' + sum.ok + ' 张，有问题的 ' + sum.problems + ' 张（见「面单明细」备注）'],
      ['出库单', sum.orders + ' 张'],
      ['货品', sum.items + ' 种，共 ' + sum.qty + ' 件'],
      ['已分配储位', sum.allocated + ' 件，' + sum.locations + ' 个储位，拣选单 ' + sum.pickLines + ' 行'],
      ['缺货', sum.shortage + ' 件（' + sum.shortItems + ' 种货品，见「缺货」）'],
      ['数量口径', '面单对应出库单的全部货品、订单数量'],
      ['推荐规则', ruleText(ctx.rule, !!(ctx.ec && ctx.ec.state === 'ok'))],
      ['说明', '储位是导出时操作人确认过的；库存是查询那一刻的，拣货时以现场为准。本表只是查询结果，没有在 WMS 里生成任务，也没有占用库存'],
    ];

    return [
      { name: '拣选单', filter: true, rows: pick, cols: [
        { h: '序号', w: 6, n: true }, { h: '库区', w: 12 }, { h: '库位', w: 20 }, { h: '货品编码', w: 20 }, { h: '货品条码', w: 30 }, { h: '货品名称', w: 46 },
        { h: '应拣数量', w: 10, n: true }, { h: '货主', w: 22 }, { h: '面单数', w: 8, n: true }] },
      { name: '面单明细', filter: true, rows: detail, cols: [
        { h: '扫描序号', w: 9, n: true }, { h: '面单号', w: 24 }, { h: '出库单号', w: 24 }, { h: '出库单状态', w: 11 }, { h: '货主', w: 22 }, { h: '货品编码', w: 20 },
        { h: '货品条码', w: 30 }, { h: '货品名称', w: 40 }, { h: '订单数量', w: 9, n: true }, { h: '库区', w: 12 }, { h: '库位', w: 20 },
        { h: '拣选数量', w: 9, n: true }, { h: '缺货数量', w: 9, n: true }, { h: '备注', w: 44 }] },
      { name: '缺货', filter: true, rows: short, cols: [
        { h: '序号', w: 6, n: true }, { h: '货品编码', w: 20 }, { h: '货品条码', w: 30 }, { h: '货品名称', w: 40 }, { h: '货主', w: 22 }, { h: '需求数量', w: 9, n: true },
        { h: '已分配', w: 9, n: true }, { h: '缺货数量', w: 9, n: true }, { h: '原因', w: 28 }, { h: '推荐范围外的可用库存', w: 34 }, { h: '缺货的面单', w: 60 }] },
      { name: '说明', filter: false, rows: info, cols: [{ h: '项目', w: 16 }, { h: '内容', w: 110 }] },
    ];
  }

  // ---------- 生成 xlsx（不依赖任何外部库：手写表格 XML + 不压缩的 zip）----------

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      t[n] = c >>> 0;
    }
    return t;
  })();

  function crc32(bytes) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  function zipStore(files, date) {
    const enc = new TextEncoder();
    const d = date || new Date();
    const dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const dosDate = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    const parts = [];
    const central = [];
    let offset = 0;
    files.forEach((f) => {
      const name = enc.encode(f.name);
      const data = f.data;
      const crc = crc32(data);
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true);
      lh.setUint16(4, 20, true);
      lh.setUint16(6, 0, true);
      lh.setUint16(8, 0, true); // 0 = 不压缩
      lh.setUint16(10, dosTime, true);
      lh.setUint16(12, dosDate, true);
      lh.setUint32(14, crc, true);
      lh.setUint32(18, data.length, true);
      lh.setUint32(22, data.length, true);
      lh.setUint16(26, name.length, true);
      lh.setUint16(28, 0, true);
      parts.push(new Uint8Array(lh.buffer), name, data);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true);
      ch.setUint16(4, 20, true);
      ch.setUint16(6, 20, true);
      ch.setUint16(8, 0, true);
      ch.setUint16(10, 0, true);
      ch.setUint16(12, dosTime, true);
      ch.setUint16(14, dosDate, true);
      ch.setUint32(16, crc, true);
      ch.setUint32(20, data.length, true);
      ch.setUint32(24, data.length, true);
      ch.setUint16(28, name.length, true);
      ch.setUint32(42, offset, true);
      central.push(new Uint8Array(ch.buffer), name);
      offset += 30 + name.length + data.length;
    });
    const cdSize = central.reduce((n, p) => n + p.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true);
    end.setUint32(16, offset, true);
    const all = parts.concat(central, [new Uint8Array(end.buffer)]);
    const out = new Uint8Array(all.reduce((n, p) => n + p.length, 0));
    let pos = 0;
    all.forEach((p) => { out.set(p, pos); pos += p.length; });
    return out;
  }

  function xmlEsc(v) {
    return String(v).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function colName(i) {
    let s = '';
    let n = i + 1;
    while (n > 0) {
      const m = (n - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  // 样式号：1 表头，2 文字，3 数字
  function sheetXml(sheet, selected) {
    const cols = sheet.cols;
    const cell = (v, r, c, numeric) => {
      const ref = colName(c) + r;
      if (v == null || v === '') return '<c r="' + ref + '" s="' + (numeric ? 3 : 2) + '"/>';
      if (numeric && typeof v === 'number' && Number.isFinite(v)) return '<c r="' + ref + '" s="3"><v>' + v + '</v></c>';
      return '<c r="' + ref + '" s="2" t="inlineStr"><is><t xml:space="preserve">' + xmlEsc(v) + '</t></is></c>';
    };
    const out = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
      '<sheetViews><sheetView workbookViewId="0"' + (selected ? ' tabSelected="1"' : '') + '><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>',
      '<cols>' + cols.map((c, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + c.w + '" customWidth="1"/>').join('') + '</cols>',
      '<sheetData>',
      '<row r="1" ht="22" customHeight="1">' + cols.map((c, i) => '<c r="' + colName(i) + '1" s="1" t="inlineStr"><is><t>' + xmlEsc(c.h) + '</t></is></c>').join('') + '</row>'];
    sheet.rows.forEach((row, ri) => {
      out.push('<row r="' + (ri + 2) + '">' + cols.map((c, ci) => cell(row[ci], ri + 2, ci, !!c.n)).join('') + '</row>');
    });
    out.push('</sheetData>');
    if (sheet.filter) out.push('<autoFilter ref="A1:' + colName(cols.length - 1) + (sheet.rows.length + 1) + '"/>');
    out.push('</worksheet>');
    return out.join('');
  }

  const STYLES_XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="2"><font><sz val="11"/><name val="Microsoft YaHei"/></font><font><b/><sz val="11"/><name val="Microsoft YaHei"/></font></fonts>' +
    '<fills count="3"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>' +
    '<fill><patternFill patternType="solid"><fgColor rgb="FFE4ECF4"/><bgColor indexed="64"/></patternFill></fill></fills>' +
    '<borders count="2"><border><left/><right/><top/><bottom/><diagonal/></border>' +
    '<border><left style="thin"><color rgb="FFB7BEC8"/></left><right style="thin"><color rgb="FFB7BEC8"/></right><top style="thin"><color rgb="FFB7BEC8"/></top><bottom style="thin"><color rgb="FFB7BEC8"/></bottom><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="4">' +
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>' +
    '<xf numFmtId="49" fontId="0" fillId="0" borderId="1" xfId="0" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment vertical="center"/></xf>' +
    '<xf numFmtId="0" fontId="1" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>' +
    '</cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
    '</styleSheet>';

  function buildXlsx(sheets, date) {
    const enc = new TextEncoder();
    const X = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
    const files = [
      { name: '[Content_Types].xml', text: X + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        sheets.map((s, i) => '<Override PartName="/xl/worksheets/sheet' + (i + 1) + '.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>').join('') +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>' },
      { name: '_rels/.rels', text: X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>' },
      { name: 'xl/workbook.xml', text: X + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
        '<bookViews><workbookView/></bookViews><sheets>' + sheets.map((s, i) => '<sheet name="' + xmlEsc(s.name) + '" sheetId="' + (i + 1) + '" r:id="rId' + (i + 1) + '"/>').join('') + '</sheets></workbook>' },
      { name: 'xl/_rels/workbook.xml.rels', text: X + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        sheets.map((s, i) => '<Relationship Id="rId' + (i + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet' + (i + 1) + '.xml"/>').join('') +
        '<Relationship Id="rId' + (sheets.length + 1) + '" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>' },
      { name: 'xl/styles.xml', text: STYLES_XML },
    ].concat(sheets.map((s, i) => ({ name: 'xl/worksheets/sheet' + (i + 1) + '.xml', text: sheetXml(s, i === 0) })));
    return zipStore(files.map((f) => ({ name: f.name, data: enc.encode(f.text) })), date);
  }

  // ---------- 查库存（post 由外面传进来，离线测时换成假的）----------

  async function collectInventory(post, codes, whCode, cfg, onProgress) {
    const rows = new Map();
    let calls = 0;
    let anon = 0;
    let size = cfg.pageSize;
    const batches = Math.ceil(codes.length / cfg.batchSize);
    for (let b = 0; b < batches; b++) {
      const batch = codes.slice(b * cfg.batchSize, (b + 1) * cfg.batchSize);
      let page = 1;
      let got = [];
      for (;;) {
        if (page > cfg.maxPages) throw fail('TOO_MANY_PAGES', String(cfg.maxPages));
        if (onProgress) onProgress(b + 1, batches, page, calls);
        let data;
        try {
          data = await post({ item_code_list: batch, warehouse_code: whCode, pagination: { page, size } });
          calls++;
        } catch (err) {
          calls++;
          // 接口嫌每页条数太大直接报错的话，也退回 20 再试一次
          if (err && err.code === 'API' && page === 1 && size !== cfg.fallbackPageSize) { size = cfg.fallbackPageSize; continue; }
          throw err;
        }
        const list = (data && data.inventory_list) || [];
        const total = num(data && data.pagination && data.pagination.total);
        const reached = (page - 1) * size + list.length;
        if (list.length && list.length < size && reached < total) {
          // 返回的比要的少、后面却还有：接口把每页条数悄悄压小了。换成页面自己用的条数，这一批从头查
          if (size === cfg.fallbackPageSize) throw fail('PAGE_SIZE', String(list.length));
          size = cfg.fallbackPageSize;
          page = 1;
          got = [];
          continue;
        }
        got = got.concat(list);
        if (!list.length || reached >= total) break;
        page++;
      }
      got.forEach((r) => rows.set(String(r.inventory_id_str || r.uuid || ('#' + anon++)), r));
    }
    return { rows: Array.from(rows.values()), calls };
  }

  if (!IN_PAGE) {
    module.exports = { CONFIG, parseScanText, maskMatches, parseOrder, interpretScan, reconcile, buildDemand, buildCandidates, allocate, buildPlans, distribute,
      pickRows, summarize, buildSheets, buildXlsx, collectInventory, crc32, fmtTime, cmpCode, ruleText,
      ecCodes, ecCodesOf, parseEcPage, collectEc, ecCandidates, addEcCandidates, ecText };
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

  function wmsPost(path, body) {
    const whCode = stored('WAREHOUSE_CODE');
    if (!/^\d+$/.test(whCode)) return Promise.reject(fail('NO_WAREHOUSE'));
    const headers = {
      'accept': 'application/json, text/plain, */*',
      'agw-js-conv': 'str',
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
    };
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

  // 异常中心在另一个网站（wms.yqn.com），WMS 页面自己访问不了（跨站），只能走油猴的 GM_xmlhttpRequest。不带登录信息，和那个页面自己的做法一样
  function ecPost(body) {
    return new Promise((resolve, reject) => {
      if (!gmXhr) { reject(fail('EC_NO_GM')); return; }
      gmXhr({
        method: 'POST',
        url: CONFIG.ec.origin + CONFIG.ec.apiPath,
        headers: { 'Content-Type': 'application/json', Accept: '*/*' },
        data: JSON.stringify(body),
        anonymous: true,
        timeout: CONFIG.ec.timeoutMs,
        onload: (res) => {
          let json = null;
          try { json = JSON.parse(res.responseText); } catch (e) { /* 不是 JSON，下面按格式不对处理 */ }
          if (!json) { reject(fail('EC_BAD', String(res.status))); return; }
          if (!json.ok) { reject(fail('EC_API', String(json.message || json.code || res.status))); return; }
          resolve(json.data || {});
        },
        onerror: () => reject(fail('EC_NETWORK')),
        ontimeout: () => reject(fail('EC_NETWORK')),
      });
    });
  }

  function errorText(err) {
    const code = err && err.code;
    if (code === 'NO_WAREHOUSE') return '没有读到当前仓库，请先在 WMS 里选好仓库';
    if (code === 'WH_CHANGED') return '当前仓库和这一批开始扫的时候不一样了，切回原来的仓库，或点「清空重来」';
    if (code === 'HTTP' || code === 'PARSE') return '请求失败（' + code + ' ' + (err.detail || '') + '），登录可能已失效，重新登录 WMS 后刷新页面';
    if (code === 'API') return 'WMS 返回错误：' + err.detail;
    if (code === 'NETWORK' || code === 'TIMEOUT') return '网络不通或请求超时';
    if (code === 'TOO_MANY_PAGES') return '库存行数太多，翻了 ' + err.detail + ' 页还没翻完';
    if (code === 'PAGE_SIZE') return '库存接口每页返回的条数和预期不一样（只回了 ' + err.detail + ' 条），为了不漏库存已停止';
    if (code === 'EC_NO_GM') return '脚本不是通过油猴运行的，访问不了异常中心';
    if (code === 'EC_NETWORK') return '连不上异常中心（' + CONFIG.ec.origin + '）或请求超时';
    if (code === 'EC_API') return '异常中心返回错误「' + err.detail + '」';
    if (code === 'EC_BAD') return '异常中心返回的内容不对（' + err.detail + '）';
    if (code === 'EC_TOO_MANY_PAGES') return '异常中心里这个货的墙太多，翻了 ' + err.detail + ' 页还没翻完';
    return '出错了：' + (err && err.message ? err.message : String(err));
  }

  // ---------- 界面 ----------

  const UI_CSS = [
    ':host { all: initial; }',
    '* { box-sizing: border-box; font-family: "Segoe UI", "Microsoft YaHei", Arial, sans-serif; }',
    // 平时只露出一条窄边，鼠标移上去才整条滑出。位置和另外两个脚本的窄边（42%、58%）错开
    '.tab { position: fixed; right: 0; top: 74%; z-index: 2147483000; writing-mode: vertical-rl; padding: 14px 7px 14px 14px;',
    '  background: #6a3fb5; color: #fff; font-size: 13px; letter-spacing: 2px; border-radius: 8px 0 0 8px;',
    '  cursor: pointer; user-select: none; transform: translateX(calc(100% - 10px)); transition: transform 0.15s; }',
    '.tab:hover { transform: none; }',
    '.ov { position: fixed; inset: 0; z-index: 2147483001; display: none; flex-direction: column; background: #f2f3f5; color: #1d2129; font-size: 13px; }',
    '.ov.on { display: flex; }',
    '.hd { display: flex; align-items: center; gap: 12px; padding: 12px 20px; background: #1d2129; color: #fff; }',
    '.ttl { font-size: 18px; font-weight: 600; }',
    '.wh { margin-left: auto; font-size: 13px; opacity: 0.85; }',
    '.hb { border: 1px solid rgba(255,255,255,0.5); background: transparent; color: #fff; font-size: 13px; padding: 6px 12px; border-radius: 6px; cursor: pointer; }',
    '.hb:hover { background: rgba(255,255,255,0.12); }',
    '.hb.arm { background: #c9190c; border-color: #c9190c; }',
    '.bd { flex: 1; min-height: 0; overflow: auto; padding: 16px 20px; display: flex; flex-direction: column; gap: 14px; }',
    '.st { font-size: 14px; line-height: 1.5; padding: 10px 14px; border-radius: 8px; white-space: pre-line; }',
    '.st.idle { background: #e5e6eb; color: #4e5969; }',
    '.st.loading { background: #e8f3ff; color: #165dff; }',
    '.st.ok { background: #e8ffea; color: #00761c; }',
    '.st.warn { background: #fff7e8; color: #b25e00; }',
    '.st.err { background: #ffece8; color: #c9190c; }',
    '.box { background: #fff; border-radius: 8px; padding: 14px 16px; display: flex; flex-direction: column; gap: 10px; }',
    '.bh { font-size: 15px; font-weight: 600; }',
    '.bar { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }',
    '.scan { font-size: 20px; padding: 10px 14px; border: 2px solid #6a3fb5; border-radius: 8px; width: 460px; max-width: 100%; outline: none; }',
    '.scan:focus { box-shadow: 0 0 0 3px rgba(106,63,181,0.2); }',
    '.last { font-size: 16px; font-weight: 600; min-height: 24px; }',
    '.last.ok { color: #00761c; }',
    '.last.warn { color: #b25e00; }',
    '.last.err { color: #c9190c; }',
    '.last.loading { color: #165dff; }',
    '.cards { display: flex; flex-wrap: wrap; gap: 10px; }',
    '.card { background: #f7f8fa; border-radius: 8px; padding: 8px 14px; min-width: 110px; }',
    '.card .k { color: #86909c; font-size: 12px; }',
    '.card .v { font-size: 22px; font-weight: 700; margin-top: 2px; }',
    '.card.bad .v { color: #c9190c; }',
    'button.act { font-size: 13px; padding: 7px 14px; border: 1px solid #c9cdd4; border-radius: 6px; background: #fff; color: #1d2129; cursor: pointer; }',
    'button.act:hover { border-color: #6a3fb5; color: #6a3fb5; }',
    'button.pri { background: #6a3fb5; border-color: #6a3fb5; color: #fff; font-weight: 600; font-size: 14px; padding: 8px 18px; }',
    'button.pri:hover { background: #57329a; border-color: #57329a; color: #fff; }',
    'button.act:disabled { opacity: 0.45; cursor: default; pointer-events: none; }',
    '.tw { overflow: auto; max-height: 46vh; border: 1px solid #e5e6eb; border-radius: 6px; }',
    'table { width: 100%; border-collapse: collapse; font-size: 13px; }',
    'th, td { text-align: left; padding: 7px 8px; border-bottom: 1px solid #e5e6eb; white-space: nowrap; vertical-align: middle; }',
    'th { position: sticky; top: 0; background: #f7f8fa; color: #4e5969; font-weight: 600; z-index: 1; }',
    'td.r, th.r { text-align: right; font-variant-numeric: tabular-nums; }',
    'td.b { font-weight: 600; }',
    'td.wrap { white-space: normal; min-width: 200px; max-width: 360px; }',
    'td.sku { border-right: 1px solid #e5e6eb; vertical-align: top; }',
    'td.bad, .bad { color: #c9190c; }',
    'td.warn { color: #b25e00; }',
    'td.good { color: #00761c; }',
    'td.muted { color: #a9aeb8; }',
    'td.ec, .ec { color: #6a3fb5; font-weight: 600; }',
    'td.short { color: #c9190c; font-weight: 600; white-space: normal; background: #fff7f5; }',
    'td.qty { font-size: 15px; font-weight: 700; text-align: right; font-variant-numeric: tabular-nums; }',
    'tr.first td { border-top: 2px solid #c9cdd4; }',
    'select { font-size: 13px; padding: 5px 6px; border: 1px solid #c9cdd4; border-radius: 6px; background: #fff; color: #1d2129; max-width: 420px; cursor: pointer; }',
    'select:focus { border-color: #6a3fb5; outline: none; }',
    '.lnk { color: #6a3fb5; cursor: pointer; user-select: none; font-size: 12px; }',
    '.lnk:hover { text-decoration: underline; }',
    'button.mini { font-size: 12px; padding: 2px 8px; border: 1px solid #c9cdd4; border-radius: 5px; background: #fff; color: #4e5969; cursor: pointer; }',
    'button.mini:hover { border-color: #c9190c; color: #c9190c; }',
    '.hint { color: #86909c; font-size: 12px; line-height: 1.6; }',
    '.empty { color: #86909c; padding: 14px 8px; }',
  ].join('\n');

  const host = document.createElement('div');
  host.id = 'ttp-repick-host';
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

  const tab = el('div', 'tab', '扫面单补拣');
  tab.title = '连续扫面单 → 推荐补拣储位（先看异常中心）→ 导出 Excel 拣选单';
  const ov = el('div', 'ov');
  const hd = el('div', 'hd');
  const whEl = el('div', 'wh');
  const clearBtn = el('button', 'hb', '清空重来');
  const closeBtn = el('button', 'hb', '返回 WMS  ✕');
  hd.append(el('div', 'ttl', '扫面单补拣'), whEl, clearBtn, closeBtn);
  const bd = el('div', 'bd');
  const st = el('div', 'st idle', '');

  // ① 扫面单
  const scanBox = el('div', 'box');
  const scanInput = el('input', 'scan');
  scanInput.type = 'text';
  scanInput.placeholder = '在这里扫面单（扫码枪扫完会自动回车）';
  scanInput.autocomplete = 'off';
  scanInput.spellcheck = false;
  const scanBar = el('div', 'bar');
  scanBar.append(scanInput, el('div', 'hint', '每扫一张查一次 WMS，可以连着扫，不用等上一张查完。也可以粘贴一串面单号（空格、换行或逗号分开）。'));
  const lastEl = el('div', 'last');
  const cardsEl = el('div', 'cards');
  const scanWrap = el('div', 'tw');
  scanBox.append(el('div', 'bh', '① 扫面单'), scanBar, lastEl, cardsEl, scanWrap);

  // ② 确认储位
  const planBox = el('div', 'box');
  const recBtn = el('button', 'act pri', '查库存并推荐储位');
  const invInfo = el('div', 'hint');
  const planBar = el('div', 'bar');
  planBar.append(recBtn, invInfo);
  const planWrap = el('div', 'tw');
  planWrap.style.maxHeight = '60vh';
  planBox.append(el('div', 'bh', '② 确认储位'), planBar, planWrap);

  // ③ 导出
  const outBox = el('div', 'box');
  const exportBtn = el('button', 'act pri', '导出 Excel 拣选单');
  const outInfo = el('div', '');
  const outBar = el('div', 'bar');
  outBar.append(exportBtn, outInfo);
  const outWrap = el('div', 'tw');
  outBox.append(el('div', 'bh', '③ 按库区、储位合并后的拣选单'), outBar, outWrap);

  bd.append(st, scanBox, planBox, outBox);
  ov.append(hd, bd);
  root.append(tab, ov);

  // scans：扫过的面单（按扫描顺序）；wh：这一批是在哪个仓库扫的；inv：最近一次查回来的库存；
  // prefs：货品编码 → 操作人改过的储位选择；plans：现在的分配结果；stale：扫的面单变了、库存还没重查
  const state = { scans: [], wh: '', busy: false, invBusy: false, inv: null, cands: null, prefs: new Map(), plans: null, stale: false, calls: 0, lastExport: null };

  function setStatus(kind, text) {
    st.className = 'st ' + kind;
    st.textContent = text;
  }

  function setLast(kind, text) {
    lastEl.className = 'last ' + kind;
    lastEl.textContent = text;
  }

  function nowSec() { return Math.floor(Date.now() / 1000); }

  // 存下来的只有查完的面单；正在排队的不存，刷新后要重扫
  function persist() {
    try {
      const done = state.scans.filter((s) => s.status !== 'pending' && s.status !== 'querying')
        .map((s) => ({ no: s.no, status: s.status, orders: s.orders || [], notes: s.notes || [], error: s.error || '', at: s.at }));
      if (!done.length) localStorage.removeItem(CONFIG.storeKey);
      else localStorage.setItem(CONFIG.storeKey, JSON.stringify({ wh: state.wh, scans: done }));
    } catch (e) { /* 存不下就不存，不影响这一次的操作 */ }
  }

  function restore() {
    try {
      const saved = JSON.parse(localStorage.getItem(CONFIG.storeKey) || 'null');
      if (!saved || !Array.isArray(saved.scans) || !saved.scans.length) return 0;
      if (saved.wh && saved.wh !== stored('WAREHOUSE_CODE')) return 0; // 换了仓库，上次的不恢复
      state.scans = saved.scans.map((s) => ({ no: String(s.no), status: s.status, orders: s.orders || [], notes: s.notes || [], error: s.error || '', at: s.at || 0, dupOf: '' }));
      state.wh = saved.wh || '';
      reconcile(state.scans);
      return state.scans.length;
    } catch (e) {
      return 0;
    }
  }

  function scanItemsText(s) {
    const items = [];
    (s.orders || []).forEach((o) => o.items.forEach((it) => items.push(it.code + ' ×' + it.qty)));
    return items;
  }

  function scanResult(s) {
    if (s.status === 'pending') return { cls: 'muted', text: '排队中' };
    if (s.status === 'querying') return { cls: 'muted', text: '查询中…' };
    if (s.status === 'notfound') return { cls: 'bad', text: '查不到出库单' };
    if (s.status === 'error') return { cls: 'bad', text: '查询失败：' + s.error };
    if (s.status === 'duporder') return { cls: 'warn', text: '和面单 ' + s.dupOf + ' 是同一张出库单，不重复计入' };
    return s.notes && s.notes.length ? { cls: 'warn', text: '已计入（' + s.notes.join('；') + '）' } : { cls: 'good', text: '已计入' };
  }

  function card(k, v, bad) {
    const c = el('div', 'card' + (bad ? ' bad' : ''));
    c.append(el('div', 'k', k), el('div', 'v', String(v)));
    return c;
  }

  function renderScans() {
    const demand = buildDemand(state.scans);
    const okN = state.scans.filter((s) => s.status === 'ok').length;
    const waiting = state.scans.filter((s) => s.status === 'pending' || s.status === 'querying').length;
    const bad = state.scans.length - okN - waiting;
    let qty = 0;
    demand.forEach((d) => { qty += d.qty; });
    cardsEl.textContent = '';
    cardsEl.append(card('已扫面单', state.scans.length), card('已计入', okN), card('货品种数', demand.size), card('要拣件数', qty));
    if (waiting) cardsEl.append(card('还在查', waiting));
    if (bad) cardsEl.append(card('有问题', bad, true));

    scanWrap.textContent = '';
    if (!state.scans.length) {
      scanWrap.append(el('div', 'empty', '还没有扫面单。'));
      return;
    }
    const table = el('table');
    const thead = el('thead');
    const hr = el('tr');
    ['序号', '面单号', '出库单号', '出库单状态', '货主', '货品 × 数量', '结果', ''].forEach((h) => hr.append(el('th', '', h)));
    thead.append(hr);
    const tbody = el('tbody');
    // 最新扫的在最上面，扫完一眼就能看到
    for (let i = state.scans.length - 1; i >= 0; i--) {
      const s = state.scans[i];
      const tr = el('tr');
      const o = s.orders && s.orders[0];
      const items = scanItemsText(s);
      const res = scanResult(s);
      const itemTd = el('td', '', items.slice(0, 3).join('；') + (items.length > 3 ? ' 等 ' + items.length + ' 种' : ''));
      itemTd.title = items.join('\n');
      const act = el('td');
      if (s.status === 'error') {
        const retry = el('button', 'mini', '重试');
        retry.addEventListener('click', () => { s.status = 'pending'; s.error = ''; renderScans(); pump(); });
        act.append(retry, document.createTextNode(' '));
      }
      const del = el('button', 'mini', '删除');
      del.addEventListener('click', () => removeScan(s));
      act.append(del);
      tr.append(el('td', 'r', String(i + 1)), el('td', 'b', s.no),
        el('td', '', s.orders && s.orders.length ? s.orders.map((x) => x.orderNo).join('、') : ''),
        el('td', '', o ? (OB_STATUS[o.status] || String(o.status)) : ''), el('td', '', o ? o.ownerName : ''), itemTd, el('td', res.cls, res.text), act);
      tbody.append(tr);
    }
    table.append(thead, tbody);
    scanWrap.append(table);
  }

  // 扫的面单有增减：已经出过的储位推荐就不作数了，要重新查库存
  function demandChanged() {
    reconcile(state.scans);
    if (state.plans) state.stale = true;
    persist();
    renderScans();
    renderPlan();
  }

  function removeScan(s) {
    const i = state.scans.indexOf(s);
    if (i < 0) return;
    state.scans.splice(i, 1);
    s.removed = true;
    if (!state.scans.length) state.wh = '';
    demandChanged();
    scanInput.focus();
  }

  function addScans(text) {
    const list = parseScanText(text);
    if (!list.length) return;
    let added = 0;
    let dup = '';
    list.forEach((no) => {
      if (state.scans.some((s) => s.no.toUpperCase() === no.toUpperCase())) { dup = no; return; }
      state.scans.push({ no, status: 'pending', orders: [], notes: [], error: '', at: nowSec(), dupOf: '' });
      added++;
    });
    if (dup && !added) setLast('warn', '✖ ' + dup + ' 已经扫过了，没有重复加');
    else if (added > 1) setLast('loading', '加了 ' + added + ' 张面单，正在逐张查询…' + (dup ? '（有重复的已跳过）' : ''));
    else if (added === 1) setLast('loading', '正在查 ' + list[list.length - 1] + ' …');
    if (added) { renderScans(); pump(); }
  }

  // 一张一张地查排队的面单
  async function pump() {
    if (state.busy) return;
    state.busy = true;
    try {
      for (;;) {
        const s = state.scans.find((x) => x.status === 'pending');
        if (!s) break;
        s.status = 'querying';
        renderScans();
        try {
          const wh = stored('WAREHOUSE_CODE');
          if (state.wh && wh !== state.wh) throw fail('WH_CHANGED');
          const data = await wmsPost(CONFIG.outbound.apiPath, { tracking_no_list: [s.no], pagination: { page: 1, size: CONFIG.outbound.pageSize } });
          state.calls++;
          if (!state.wh) state.wh = wh;
          Object.assign(s, interpretScan(s.no, data.data || []));
        } catch (err) {
          s.status = 'error';
          s.error = errorText(err);
        }
        if (!s.removed) {
          demandChanged();
          const res = scanResult(s);
          const items = scanItemsText(s);
          if (s.status === 'ok') setLast(res.cls === 'good' ? 'ok' : 'warn', '✔ ' + s.no + ' → ' + s.orders.map((o) => o.orderNo).join('、') + '：' + items.join('；') + (s.notes.length ? '（' + s.notes.join('；') + '）' : ''));
          else setLast(s.status === 'duporder' ? 'warn' : 'err', '✖ ' + s.no + '：' + res.text);
        }
        await sleep(CONFIG.gapMs);
      }
    } finally {
      state.busy = false;
    }
  }

  function rebuildPlans() {
    state.plans = state.cands ? buildPlans(buildDemand(state.scans), state.cands, state.prefs) : null;
  }

  function prefOf(code) {
    let p = state.prefs.get(code);
    if (!p) { p = { order: [], excluded: new Set() }; state.prefs.set(code, p); }
    return p;
  }

  // 把某一行的储位换成另一个：现在这几行的储位顺序保留，只把这一行换掉
  function chooseLoc(plan, lineIndex, loc) {
    const p = prefOf(plan.code);
    const order = plan.lines.map((l) => l.loc);
    order[lineIndex] = loc;
    p.order = order.filter((x, i) => order.indexOf(x) === i);
    p.excluded.delete(loc);
    rebuildPlans();
    renderPlan();
  }

  function excludeLoc(plan, loc) {
    const p = prefOf(plan.code);
    p.excluded.add(loc);
    p.order = plan.lines.map((l) => l.loc).filter((x) => x !== loc);
    rebuildPlans();
    renderPlan();
  }

  function resetPref(plan) {
    state.prefs.delete(plan.code);
    rebuildPlans();
    renderPlan();
  }

  function locLabel(c, excluded) {
    if (c.ec) return c.loc + '（' + c.zone + '）有 ' + c.available + ' 件' + (excluded ? ' · 已排除' : '');
    return c.loc + '（' + c.zone + '）可用 ' + c.available + (c.occupied > 0 ? ' · 有占用 ' + c.occupied : '') + (excluded ? ' · 已排除' : '');
  }

  function shortText(p) {
    return '缺 ' + p.shortage + ' 件：' + p.reason + (p.outside ? '。推荐范围外还有可用库存：' + p.outside : '');
  }

  function renderPlan() {
    recBtn.disabled = state.invBusy;
    const sum = state.plans ? summarize(state.scans, state.plans) : null;
    exportBtn.disabled = !state.plans || state.stale || state.invBusy || !state.plans.length;
    planWrap.textContent = '';
    outWrap.textContent = '';
    outInfo.textContent = '';
    outInfo.className = '';
    if (!state.plans) {
      invInfo.className = 'hint';
      invInfo.textContent = '面单扫完后点这个按钮，按货品去查 WMS 库存和异常中心的格口。';
      planWrap.append(el('div', 'empty', '还没有查库存。'));
      outWrap.append(el('div', 'empty', '确认储位之后，这里是合并好的拣选单。'));
      return;
    }
    const ec = state.inv.ec;
    invInfo.className = state.stale || ec.state === 'failed' ? 'bad' : 'hint';
    invInfo.textContent = state.stale
      ? '扫的面单有变化，下面还是之前的结果。请再点一次「查库存并推荐储位」。'
      : '库存查询时间 ' + fmtTime(state.inv.asOf, state.inv.tz) + '，查了 ' + state.inv.items + ' 种货品，WMS 发了 ' + state.inv.calls + ' 个请求' +
        (ec.state === 'ok' ? '，异常中心查了 ' + ec.codes + ' 个码（' + ec.calls + ' 个请求），' + sum.ecItems + ' 种货品从格口拣。拣货前隔得久了可以再点一次重查。'
          : ec.state === 'failed' ? '。异常中心没查成：' + ec.reason + '。下面推荐的都是 WMS 储位，再点一次按钮可以重查。'
            : '。' + ec.reason + '，没有查异常中心。');

    if (!state.plans.length) {
      planWrap.append(el('div', 'empty', '没有要拣的货品。'));
    } else {
      const table = el('table');
      const thead = el('thead');
      const hr = el('tr');
      [['货品编码'], ['货品名称'], ['要拣', 'r'], ['面单数', 'r'], ['储位（可以改）'], ['库区'], ['从这里拣', 'r'], ['该储位可用', 'r'], ['占用', 'r'], ['']].forEach((h) => hr.append(el('th', h[1] || '', h[0])));
      thead.append(hr);
      const tbody = el('tbody');
      state.plans.forEach((p) => {
        const pref = state.prefs.get(p.code);
        const excluded = (pref && pref.excluded) || new Set();
        const rowCount = Math.max(1, p.lines.length) + (p.shortage > 0 && p.lines.length ? 1 : 0);
        const skuCells = () => {
          const name = el('td', 'sku wrap', p.name);
          if (p.ecQty > 0) name.append(document.createElement('br'), el('span', 'ec', '异常中心有 ' + p.ecQty + ' 件'));
          if (p.customized) {
            name.append(document.createElement('br'));
            const back = el('span', 'lnk', '恢复推荐的储位');
            back.addEventListener('click', () => resetPref(p));
            name.append(back);
          }
          const cells = [el('td', 'sku b', p.code), name, el('td', 'sku qty', String(p.qty)), el('td', 'sku r', String(p.waybills))];
          cells.forEach((c) => { c.rowSpan = rowCount; });
          return cells;
        };
        const shortCell = () => {
          const td = el('td', 'short', shortText(p));
          td.colSpan = 6;
          return td;
        };
        if (!p.lines.length) {
          const tr = el('tr', 'first');
          tr.append(...skuCells(), shortCell());
          tbody.append(tr);
          return;
        }
        p.lines.forEach((l, i) => {
          const tr = el('tr', i === 0 ? 'first' : '');
          if (i === 0) tr.append(...skuCells());
          const sel = el('select');
          p.candidates.forEach((c) => {
            const opt = el('option', '', locLabel(c, excluded.has(c.loc)));
            opt.value = c.loc;
            sel.append(opt);
          });
          sel.value = l.loc;
          sel.addEventListener('change', () => chooseLoc(p, i, sel.value));
          const selTd = el('td');
          selTd.append(sel);
          const drop = el('button', 'mini', '不用这个储位');
          drop.title = '这个货品不从这个储位拣，数量自动改到其他储位';
          drop.addEventListener('click', () => excludeLoc(p, l.loc));
          const dropTd = el('td');
          dropTd.append(drop);
          tr.append(selTd, el('td', l.ec ? 'ec' : '', l.zone), el('td', 'qty', String(l.qty)), el('td', 'r', String(l.available)),
            el('td', 'r' + (l.occupied > 0 ? ' b' : ' muted'), l.ec ? '—' : String(l.occupied)), dropTd);
          tbody.append(tr);
        });
        if (p.shortage > 0) {
          const tr = el('tr');
          tr.append(shortCell());
          tbody.append(tr);
        }
      });
      table.append(thead, tbody);
      planWrap.append(table);
    }

    outInfo.textContent = '共 ' + sum.locations + ' 个储位、' + sum.pickLines + ' 行、' + sum.allocated + ' 件' + (sum.ecQty ? '（其中异常中心的格口 ' + sum.ecQty + ' 件）' : '') +
      (sum.shortage ? '；缺货 ' + sum.shortage + ' 件（' + sum.shortItems + ' 种货品），会单独列在 Excel 的「缺货」里' : '；没有缺货');
    outInfo.className = sum.shortage ? 'bad' : '';
    const rows = pickRows(state.plans);
    if (!rows.length) {
      outWrap.append(el('div', 'empty', '没有可以拣的储位。'));
      return;
    }
    const table = el('table');
    const thead = el('thead');
    const hr = el('tr');
    [['序号', 'r'], ['库区'], ['库位'], ['货品编码'], ['货品名称'], ['应拣数量', 'r'], ['面单数', 'r']].forEach((h) => hr.append(el('th', h[1] || '', h[0])));
    thead.append(hr);
    const tbody = el('tbody');
    rows.forEach((r, i) => {
      const tr = el('tr');
      tr.append(el('td', 'r', String(i + 1)), el('td', r.ec ? 'ec' : '', r.zone), el('td', 'b', r.loc), el('td', '', r.code), el('td', 'wrap', r.name), el('td', 'qty', String(r.qty)), el('td', 'r', String(r.waybills)));
      tbody.append(tr);
    });
    table.append(thead, tbody);
    outWrap.append(table);
  }

  // 查异常中心。查不成不算整次失败：这一次推荐的就只有 WMS 储位，原因写在 reason 里，界面和 Excel 上都标出来
  async function loadEc(demand, cands, wh) {
    const asOf = nowSec();
    const whCode = CONFIG.ec.warehouses[wh];
    if (!whCode) return { state: 'off', reason: '当前仓库没有配置异常中心', byCode: new Map(), calls: 0, codes: 0, asOf };
    const all = [];
    const seen = new Set();
    demand.forEach((d) => ecCodesOf(d, cands).forEach((c) => { if (!seen.has(c)) { seen.add(c); all.push(c); } }));
    let sent = 0;
    // 连不上的再试一次，别的错误直接报
    const post = async (body) => {
      sent++;
      try { return await ecPost(body); } catch (err) {
        if (err.code !== 'EC_NETWORK') throw err;
        await sleep(600);
        sent++;
        return ecPost(body);
      }
    };
    try {
      const res = await collectEc(post, all, whCode, CONFIG.ec, (done, n) => setStatus('loading', '正在查异常中心：' + done + ' / ' + n + ' 个码'));
      return { state: 'ok', reason: '', byCode: res.byCode, calls: sent, codes: all.length, asOf };
    } catch (err) {
      return { state: 'failed', reason: errorText(err), byCode: new Map(), calls: sent, codes: all.length, asOf };
    }
  }

  async function recommend() {
    if (state.invBusy) return;
    if (state.scans.some((s) => s.status === 'pending' || s.status === 'querying')) { setStatus('warn', '还有面单在查询中，等查完再点。'); return; }
    const demand = buildDemand(state.scans);
    if (!demand.size) { setStatus('warn', '还没有查到货品的面单，先扫面单。'); return; }
    const wh = stored('WAREHOUSE_CODE');
    if (state.wh && wh !== state.wh) { setStatus('err', errorText(fail('WH_CHANGED')) + '。'); return; }
    state.invBusy = true;
    renderPlan();
    setStatus('loading', '开始查库存…');
    try {
      const codes = Array.from(demand.keys());
      let sent = 0;
      const post = async (body) => {
        if (sent++) await sleep(CONFIG.gapMs);
        return wmsPost(CONFIG.inventory.apiPath, body);
      };
      const res = await collectInventory(post, codes, wh, CONFIG.inventory,
        (b, n, page, calls) => setStatus('loading', '正在查库存：第 ' + b + ' / ' + n + ' 批货品，第 ' + page + ' 页（已发 ' + calls + ' 个请求）'));
      state.calls += res.calls;
      // 先有 WMS 库存里登记的条码，才知道拿哪些码去异常中心查
      const cands = buildCandidates(res.rows, CONFIG.rule);
      const ec = await loadEc(demand, cands, wh);
      state.inv = { rows: res.rows, asOf: nowSec(), tz: warehouseTz(), calls: res.calls, items: codes.length, ec };
      state.cands = ec.state === 'ok' ? addEcCandidates(cands, demand, ec.byCode, CONFIG.ec.zoneName) : cands;
      state.stale = false;
      rebuildPlans();
      const sum = summarize(state.scans, state.plans);
      setStatus(sum.shortage || ec.state === 'failed' ? 'warn' : 'ok', '库存查完：' + sum.items + ' 种货品共 ' + sum.qty + ' 件，已推荐储位 ' + sum.allocated + ' 件' +
        (sum.ecQty ? '（其中异常中心的格口 ' + sum.ecQty + ' 件）' : '') +
        (sum.shortage ? '，缺货 ' + sum.shortage + ' 件（' + sum.shortItems + ' 种，排在最前面）' : '') +
        (ec.state === 'failed' ? '。\n异常中心没查成：' + ec.reason + '。这次推荐的都是 WMS 储位，再点一次按钮可以重查' : '') +
        '。\n储位不合适的在下拉框里改，或点「不用这个储位」；确认后点「导出 Excel 拣选单」。');
    } catch (err) {
      setStatus('err', errorText(err) + '。' + (state.plans ? '\n下面还是之前的结果。' : ''));
    } finally {
      state.invBusy = false;
      renderPlan();
    }
  }

  function buildExport() {
    const now = nowSec();
    const tz = state.inv ? state.inv.tz : warehouseTz();
    const sheets = buildSheets({ scans: state.scans, plans: state.plans, tz, nowSec: now, invAsOf: state.inv.asOf, whName: stored('WAREHOUSE_NAME'), rule: CONFIG.rule, ec: state.inv.ec });
    const p = tzParts(tz, now);
    return { name: '补拣拣选单_' + p.year + p.month + p.day + '_' + p.hour + p.minute + p.second + '.xlsx', bytes: buildXlsx(sheets), sheets };
  }

  function exportXlsx() {
    if (!state.plans || !state.plans.length) { setStatus('warn', '先点「查库存并推荐储位」。'); return; }
    if (state.stale) { setStatus('warn', '扫的面单有变化，先再点一次「查库存并推荐储位」，再导出。'); return; }
    const out = buildExport();
    const url = URL.createObjectURL(new Blob([out.bytes], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = out.name;
    root.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    state.lastExport = { name: out.name, size: out.bytes.length, at: nowSec() };
    setStatus('ok', '已导出 ' + out.name + '（在浏览器的下载里）。要开始下一批，点右上角「清空重来」。');
  }

  let armTimer = null;
  function clearAll() {
    // 不弹确认框（弹框会卡住页面），改成连点两次
    if (!clearBtn.classList.contains('arm')) {
      clearBtn.classList.add('arm');
      clearBtn.textContent = '再点一次确认清空';
      armTimer = setTimeout(() => { clearBtn.classList.remove('arm'); clearBtn.textContent = '清空重来'; }, 3000);
      return;
    }
    clearTimeout(armTimer);
    clearBtn.classList.remove('arm');
    clearBtn.textContent = '清空重来';
    state.scans.forEach((s) => { s.removed = true; });
    state.scans = [];
    state.wh = '';
    state.inv = null;
    state.cands = null;
    state.plans = null;
    state.stale = false;
    state.prefs.clear();
    persist();
    setLast('', '');
    setStatus('idle', '已清空，可以开始扫新的一批。');
    renderScans();
    renderPlan();
    scanInput.focus();
  }

  function open() {
    ov.classList.add('on');
    whEl.textContent = stored('WAREHOUSE_NAME');
    scanInput.focus();
  }

  function close() {
    ov.classList.remove('on');
  }

  scanInput.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const text = scanInput.value;
    scanInput.value = '';
    addScans(text);
  });
  scanInput.addEventListener('paste', (e) => {
    const text = (e.clipboardData && e.clipboardData.getData('text')) || '';
    if (parseScanText(text).length < 2) return; // 只贴一个号就照常贴进输入框，等回车
    e.preventDefault();
    scanInput.value = '';
    addScans(text);
  });
  // 面板开着时，焦点不在输入框上（比如刚点过表格）扫码也不能丢：把按键引回扫描框
  document.addEventListener('keydown', (e) => {
    if (!ov.classList.contains('on') || e.ctrlKey || e.metaKey || e.altKey) return;
    const active = root.activeElement;
    if (active && /^(INPUT|SELECT|TEXTAREA|BUTTON)$/.test(active.tagName)) return;
    if (e.key.length === 1) scanInput.focus();
  }, true);

  tab.addEventListener('click', open);
  closeBtn.addEventListener('click', close);
  clearBtn.addEventListener('click', clearAll);
  recBtn.addEventListener('click', recommend);
  exportBtn.addEventListener('click', exportXlsx);

  const restored = restore();
  if (restored) {
    const first = state.scans.reduce((m, s) => (s.at && (!m || s.at < m) ? s.at : m), 0);
    setStatus('warn', '上次扫的 ' + restored + ' 张面单还在' + (first ? '（最早一张是 ' + fmtTime(first, warehouseTz()) + ' 扫的）' : '') + '。接着扫就继续这一批；要开始新的一批，先点右上角「清空重来」。');
  } else {
    setStatus('idle', '先扫面单，扫完点「查库存并推荐储位」，确认储位后导出 Excel。这个工具只查询，不会改 WMS 和异常中心里的任何数据。');
  }
  renderScans();
  renderPlan();

  // 下面这些主要给调试和模拟页用
  PAGE.__ttpRepick = {
    open, close,
    scan: addScans,
    recommend,
    // 直接拿几个码去异常中心查，看通不通
    ecQuery: (codes) => collectEc(ecPost, codes, CONFIG.ec.warehouses[stored('WAREHOUSE_CODE')], CONFIG.ec).then((r) => ({ calls: r.calls, hits: Array.from(r.byCode.entries()) })),
    choose: (code, lineIndex, loc) => { const p = (state.plans || []).find((x) => x.code === code); if (p) chooseLoc(p, lineIndex, loc); },
    exclude: (code, loc) => { const p = (state.plans || []).find((x) => x.code === code); if (p) excludeLoc(p, loc); },
    exportXlsx,
    buildExport,
    clear: () => { clearBtn.classList.add('arm'); clearAll(); },
    getState: () => state,
    config: CONFIG,
  };

  // 挂在 <html> 下而不是 <body> 里，页面框架重绘 body 时不会被带走
  document.documentElement.appendChild(host);
})();
