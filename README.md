# TT-dashboardscripts
TT Tampermonkey scripts

## 脚本

| 脚本 | 用途 | 安装 |
| --- | --- | --- |
| 合流看板 | 在 TTP WMS 页面里看普通拣选单走到哪一步：待拣选（WMS 里的已创建 / 待拣选 / 已分配，卡片上标出是哪一种）、拣选中、已拣选、合流中、合流完成、待播种、播种中 | [点这里安装](https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-merge-board.user.js) |
| 一单一看板 | 在 TTP WMS 页面里看单品单件（一单一）拣选单的拣货和复核进度：待拣选、拣选中、已拣选、复核中；卡片上写共多少单、各应出库日期多少单、已拣多少单，复核中的写已复核多少单、每个复核员复核了多少、第一个到最后一个包裹用了多久；可以按应出库日期筛选，每种状态的卡片可以收起 | [点这里安装](https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-single-board.user.js) |
| 一周积压明细 | 列出过去一周还没出库的出库单挂在哪些拣选单上、各应出库日期积压多少单，标出正在播种的拣选单；再勾选拣选单查任务进度和合流库位 | [点这里安装](https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-backlog.user.js) |
| 拣选容器标签打印 | 扫拣选容器号，打一张 4×6 标签：人播 / 机播、拣选单号、拣选完成日期；还在等合流的印「待合流」和合流库位 | [点这里安装](https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-pick-label.user.js) |
| 扫面单补拣 | 连续扫面单，按面单对应出库单的货品和数量推荐补拣储位，确认后按库区、储位合并导出 Excel 拣选单 | [点这里安装](https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-repick.user.js) |

## 怎么装

1. 浏览器先装好 [Tampermonkey](https://www.tampermonkey.net/)（油猴）。
2. 点上表里的「点这里安装」，在弹出的页面点「安装」。要哪个装哪个，互不影响。
3. 打开或刷新 WMS 页面，右侧边缘会多出写着脚本名字的窄边（一单一看板、合流看板、积压明细、标签打印、扫面单补拣），鼠标移上去点开。

标签打印另外要做的：

- 把标签打印机设成 Windows 默认打印机，纸张设成 4×6 英寸、纵向。
- 平常启动的 Chrome 每打一张会弹一次打印对话框。想不弹：先关掉所有 Chrome 窗口，再用带 `--kiosk-printing` 参数的方式启动 Chrome（这种方式下所有打印都不再弹对话框，直接出纸）。

## 怎么更新

装过之后不用再管：这里每发一个新版本，油猴会自己换成新的（默认大约一天检查一次）。
想马上拿到新版本：点浏览器右上角的油猴图标 →「检查用户脚本更新」。

## 说明

- 脚本只读数据，不改 WMS 里的任何单据。
- 合流看板、一单一看板提示「WMS 要求做滑块验证」时：脚本已经停查这一项，不会自动重试。请在 WMS 里打开「交易发货单」页面，自己拖完弹出的滑块、等列表正常出来，再回看板把「查应出库日期」（一单一看板勾「查应出库日期」或「查复核明细」哪个都行）的勾去掉再勾上，点刷新。
- 一单一看板的「查应出库日期」和「查复核明细」用的都是交易发货单这个接口，一张拣选单查一次、查到就记住。不需要看应出库日期时把「查应出库日期」的勾去掉，请求会少很多，也更不容易被要求滑块验证。
- 一单一看板只显示最近 7 天内建的拣选单，更早还停在已拣选 / 复核中的老单不显示（右上角写着有几张）；复核完的拣选单会自己从看板上消失。
- 脚本用的是你自己在 WMS 里的登录，不保存账号密码。合流看板和积压明细为了查自动播种的状态，会把 RCS 的登录信息存在你自己浏览器的油猴里，只发回 RCS，不发到别处。
