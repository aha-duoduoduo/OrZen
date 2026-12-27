# 标志与 App 图标

管标志的图形、颜色、用法和 App 图标的生成；改标志或图标前先读，改了就更新这份。

OrZen 读作 or Zen，意思是“或者，禅”：可以选择任何 Agent、任何主机，用的时候是简洁、专注的禅意。

![App 图标的四种外观：默认、深色、透明、着色](../Brand/app-icon-preview.png)

## 一隙

一个安静的圆角方形，被一道柔和的 S 形弯缝分成两半。两半是“或者”，中间的空白是“禅”。S 关于中心对称，所以两半全等，一半转半圈就是另一半。

图形由 `Brand/logo.py` 按几个数生成，在 256 的画布上：

| 部分 | 数值 |
|---|---|
| 圆角方形 | 超椭圆，宽 172，指数 4.2（2 是圆，越大越方） |
| S 曲线 | 经过 (170, 24)、(154, 96)、(102, 160)、(86, 232) 的平滑曲线，两端沿原方向延长到形外 |
| 弯缝 | 宽 15；小尺寸版宽 22 |
| 图标里的大小 | 1024 画布上宽 640 |

改图形只改这几个数，然后运行 `uv run --with shapely python Brand/logo.py`，它会重写 `Brand/` 下的标志和 `OrZenShared/AppIcon.icon/Assets/` 下的两个图层。轮廓先按多边形算出，再拟合成三十多段三次贝塞尔曲线，文件在 1.5 KB 左右，可以直接在矢量软件里编辑。

## 颜色

| 名称 | 色值 | 用途 |
|---|---|---|
| 墨 | `#1C1D21` | 浅色底上的标志 |
| 纸 | `#ECE9E2` | 深色底上的标志 |
| 图标浅色底 | `#F6F4EF` → `#E8E5DE` | 自上而下的渐变 |
| 图标深色底 | `#26272C` → `#121316` | 自上而下的渐变 |

只用这两种颜色和黑、白。标志永远是单色，两半同色。

## 文件

| 文件 | 用途 |
|---|---|
| `Brand/orzen-mark.svg` | 颜色跟随文字（`currentColor`），网页里直接内联 |
| `Brand/orzen-mark-ink.svg`、`-paper.svg` | 墨色、纸色 |
| `Brand/orzen-mark-black.svg`、`-white.svg` | 单色印刷、反白 |
| `Brand/orzen-mark-small.svg` | 32 px 及以下（favicon、菜单栏），弯缝加宽，避免糊在一起 |
| `Brand/app-icon-preview.png` | App 图标四种外观的预览（由 ictool 渲染） |
| `OrZenShared/AppIcon.icon` | Icon Composer 文件，App 的图标 |

## App 图标

`OrZenShared/AppIcon.icon` 是 Xcode 26 的 Icon Composer 文件：底色一层，两半各一层，都开了玻璃效果，系统会加上高光和阴影。浅色外观是纸色底、墨色两半；深色外观是墨色底、纸色两半；透明与着色两种由系统按单色外观（`icon.json` 里的 `tinted`）生成，两半在单色外观里是白色，所以透明样式下和其他 App 的图形一样亮。Dock 里显示哪一种由“系统设置 > 外观”决定。

XcodeGen 给 App 目标默认设了 `ASSETCATALOG_COMPILER_APPICON_NAME = AppIcon`，构建时 actool 按这个名字把它编译成 `AppIcon.icns` 和 `Assets.car`。XcodeGen 把 `.icon` 标成 `wrapper.icon`，Xcode 不认识这个类型，所以 `postGenCommand` 把它改成 Xcode 自己用的 `folder.iconcomposer.icon`，这样在 Xcode 里双击会用 Icon Composer 打开。构建本身不受这个类型影响。

重新构建后如果 Dock 里还是旧图标，`touch` 一下构建出的 `OrZen.app` 再打开：系统的图标缓存按 App 包的修改时间判断要不要更新，而增量构建不改这个时间。

在 Icon Composer 里改了颜色或玻璃参数，直接保存即可；改了形状要回到 `logo.py`，否则下次运行会覆盖图层。检查效果不必构建 App：

```bash
"/Applications/Xcode.app/Contents/Applications/Icon Composer.app/Contents/Executables/ictool" \
  OrZenShared/AppIcon.icon --export-image --output-file icon.png \
  --platform macOS --rendition Default --width 1024 --height 1024 --scale 1
```

`--rendition` 可以是 `Default`、`Dark`、`ClearLight`、`ClearDark`、`TintedLight`、`TintedDark`。文件的 `supported-platforms` 是 `shared`，各平台共用这一个文件。

## 使用

- 留白：四周至少留出标志宽度的四分之一。
- 最小尺寸：屏幕上 16 px，16–32 px 用小尺寸版；印刷 6 mm。
- 底色：纸、墨、白、黑，或者足够平的照片区域；其他颜色上用黑或白。
- 不要：旋转或镜像（镜像后 S 变成反向）、拉伸、改弯缝的宽度和弯度、两半用不同颜色、加描边、阴影或渐变（App 图标的玻璃效果由系统加）。

网页的 favicon 与 webmanifest 从 `orzen-mark.svg` 和 `orzen-mark-small.svg` 生成。
