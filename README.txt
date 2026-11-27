就留美模拟器 · 纯静态前端
=========================

后端地址已写入 config.js 的 JSMS_ORIGIN，换实例只改这一行。
当前后端： http://play.simpfun.cn:28908

结构
  index.html      入口（必需）
  admin.html      管理台
  *.css / *.js    页面样式与脚本
  images/         图片资源（logo.png 可作封面）
  .nojekyll       GitHub Pages 用，别删

部署
  1. 整个目录丢到静态托管的根目录
  2. 项目页要注意子路径（如 /repo/），需把相对路径改成 ../ 或直接用自定义域名
  3. https 页面不能请求 http 后端，需给后端也配 https
