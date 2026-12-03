# DG_Ring0x0 
Adaptive Resource Management Agent for openEuler - OS Competition 2026

架構設計:

![初版架構](image/DG_Ring0x0_01.png)
參考 :  [PI SDK](https://github.com/earendil-works/pi/tree/main)

install :
```sh
git clone https://github.com/ghsc223311/DG_Ring0x0.git
npm ci
cp .env.example .env
```
在.env加入自己的api `DEEPSEEK_API_KEY=your_api_key`

配置模型:
```sh
npm run pi
/model
```
選中要用的模型
启動 Agent:
```sh
npm start
```
使用示例:
```sh
DG_Ring0x0 > hi
DG_Ring0x0 > 查看当前 CPU 信息
DG_Ring0x0 > 分析当前内存使用情况
DG_Ring0x0 > 分析当前系统资源使用情况
```
工具列表:
- [scx](https://github.com/sched-ext/scx)
- cgroup v1/v2


env : 
本項目使用了 `openEuler 24.03 LTS SP3 x86_64` 環境進行開發
