# TT-dashboardscripts
TT Tampermonkey scripts

## 脚本

| 脚本 | 用途 | 安装 |
| --- | --- | --- |
| 合流看板 | 在 TTP WMS 页面里看普通拣选单走到哪一步：已创建、待拣选、已分配、拣选中、已拣选、合流中、合流完成、待播种、播种中 | [点这里安装](https://raw.githubusercontent.com/yeyuancheng1206-png/TT-dashboardscripts/main/ttp-merge-board.user.js) |

## 怎么装

1. 浏览器先装好 [Tampermonkey](https://www.tampermonkey.net/)（油猴）。
2. 点上表里的「点这里安装」，在弹出的页面点「安装」。
3. 打开或刷新 WMS 页面，右侧边缘会多出一条橙色窄边「合流看板」，鼠标移上去点开。

## 怎么更新

装过之后不用再管：这里每发一个新版本，油猴会自己换成新的（默认大约一天检查一次）。
想马上拿到新版本：点浏览器右上角的油猴图标 →「检查用户脚本更新」。

## 说明

- 脚本只读数据，不改 WMS 里的任何单据。
- 脚本用的是你自己在 WMS 里的登录，不保存账号密码。为了查自动播种的状态，会把 RCS 的登录信息存在你自己浏览器的油猴里，只发回 RCS，不发到别处。
