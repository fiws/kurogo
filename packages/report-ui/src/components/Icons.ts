import type * as Html from "effect/ui/html/Html"

const svgAttrs = (size = 16) =>
  ({
    width: String(size),
    height: String(size),
    viewBox: "0 0 24 24",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.75",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true"
  }) as const

export const BrandMark = <M>(h: Html.H<M>) =>
  h.svg.class("brand-mark").attrs({
    width: "18",
    height: "18",
    viewBox: "0 0 20 20",
    fill: "none",
    "aria-hidden": "true"
  }).children(
    h.rect.attrs({
      x: "2",
      y: "2",
      width: "16",
      height: "16",
      rx: "3.5",
      stroke: "currentColor",
      "stroke-width": "1.6"
    }),
    h.path.attrs({
      d: "M7 6.5v7M13 6.5 8.5 10l4.5 3.5",
      stroke: "currentColor",
      "stroke-width": "1.6",
      "stroke-linecap": "round",
      "stroke-linejoin": "round"
    })
  )

export const SunIcon = <M>(h: Html.H<M>, size = 16) =>
  h.svg.class("icon icon-sun").attrs(svgAttrs(size)).children(
    h.circle.attrs({ cx: "12", cy: "12", r: "4" }),
    h.path.attr(
      "d",
      "M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"
    )
  )

export const MoonIcon = <M>(h: Html.H<M>, size = 16) =>
  h.svg.class("icon icon-moon").attrs(svgAttrs(size)).children(
    h.path.attr(
      "d",
      "M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"
    )
  )

export const SearchIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.circle.attrs({ cx: "11", cy: "11", r: "7" }),
    h.path.attr("d", "m20 20-3.5-3.5")
  )

export const CopyIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.rect.attrs({ width: "14", height: "14", x: "8", y: "8", rx: "2", ry: "2" }),
    h.path.attr("d", "M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2")
  )

export const CheckIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M20 6 9 17l-5-5")
  )

export const CloseIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M18 6 6 18M6 6l12 12")
  )

export const ChevronRightIcon = <M>(h: Html.H<M>, size = 13) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "m9 18 6-6-6-6")
  )

export const ChevronDownIcon = <M>(h: Html.H<M>, size = 13) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "m6 9 6 6 6-6")
  )

export const StatusPassIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.circle.attrs({ cx: "12", cy: "12", r: "9" }),
    h.path.attr("d", "m9 12 2 2 4-4")
  )

export const StatusFailIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.circle.attrs({ cx: "12", cy: "12", r: "9" }),
    h.path.attr("d", "m15 9-6 6M9 9l6 6")
  )

export const StatusFlakyIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M21 12a9 9 0 0 0-9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"),
    h.path.attr("d", "M3 3v5h5"),
    h.path.attr("d", "M3 12a9 9 0 0 0 9 9 9.75 9.75 0 0 0 6.74-2.74L21 16"),
    h.path.attr("d", "M16 16h5v5")
  )

export const StatusBlockedIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.circle.attrs({ cx: "12", cy: "12", r: "9" }),
    h.path.attr("d", "m5.6 5.6 12.8 12.8")
  )

export const StatusSkippedIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.circle.attrs({ cx: "12", cy: "12", r: "9" }),
    h.path.attr("d", "M8 12h8")
  )

export const LayersIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "m12 2 9 5-9 5-9-5 9-5Z"),
    h.path.attr("d", "m3 12 9 5 9-5"),
    h.path.attr("d", "m3 17 9 5 9-5")
  )

export const ClockIcon = <M>(h: Html.H<M>, size = 13) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.circle.attrs({ cx: "12", cy: "12", r: "9" }),
    h.path.attr("d", "M12 7v5l3 2")
  )

export const ImageIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.rect.attrs({ width: "18", height: "18", x: "3", y: "3", rx: "2", ry: "2" }),
    h.circle.attrs({ cx: "9", cy: "9", r: "2" }),
    h.path.attr("d", "m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21")
  )

export const FileCodeIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"),
    h.path.attr("d", "M14 2v4a2 2 0 0 0 2 2h4"),
    h.path.attr("d", "m10 13-2 2 2 2M14 17l2-2-2-2")
  )

export const TerminalIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "m4 17 6-6-6-6"),
    h.path.attr("d", "M12 19h8")
  )

export const AlertIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"),
    h.path.attr("d", "M12 9v4"),
    h.path.attr("d", "M12 17h.01")
  )

export const DownloadIcon = <M>(h: Html.H<M>, size = 13) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"),
    h.path.attr("d", "m7 10 5 5 5-5"),
    h.path.attr("d", "M12 15V3")
  )

export const SlidersIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M4 6h16M7 12h10M10 18h4")
  )

export const GitBranchIcon = <M>(h: Html.H<M>, size = 13) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.circle.attrs({ cx: "6", cy: "5", r: "2" }),
    h.circle.attrs({ cx: "6", cy: "19", r: "2" }),
    h.circle.attrs({ cx: "18", cy: "7", r: "2" }),
    h.path.attr("d", "M6 7v10M18 9a9 9 0 0 1-9 9")
  )

export const GitCommitIcon = <M>(h: Html.H<M>, size = 13) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.circle.attrs({ cx: "12", cy: "12", r: "3" }),
    h.path.attr("d", "M3 12h6M15 12h6")
  )

export const CalendarIcon = <M>(h: Html.H<M>, size = 13) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.rect.attrs({ width: "18", height: "18", x: "3", y: "4", rx: "2" }),
    h.path.attr("d", "M16 2v4M8 2v4M3 10h18")
  )

export const FileIcon = <M>(h: Html.H<M>, size = 13) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"),
    h.path.attr("d", "M14 2v4a2 2 0 0 0 2 2h4")
  )

export const CpuIcon = <M>(h: Html.H<M>, size = 13) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.rect.attrs({ width: "14", height: "14", x: "5", y: "5", rx: "2" }),
    h.path.attr("d", "M9 2v3M15 2v3M9 19v3M15 19v3M2 9h3M2 15h3M19 9h3M19 15h3")
  )

export const RepeatIcon = <M>(h: Html.H<M>, size = 13) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "m17 2 4 4-4 4"),
    h.path.attr("d", "M3 11v-1a4 4 0 0 1 4-4h14"),
    h.path.attr("d", "m7 22-4-4 4-4"),
    h.path.attr("d", "M21 13v1a4 4 0 0 1-4 4H3")
  )

export const ListChecksIcon = <M>(h: Html.H<M>, size = 13) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "m3 7 2 2 4-4M3 17l2 2 4-4M13 6h8M13 12h8M13 18h8")
  )

export const GaugeIcon = <M>(h: Html.H<M>, size = 14) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "m12 14 4-4"),
    h.path.attr("d", "M3.34 19a10 10 0 1 1 17.32 0")
  )

export const InboxIcon = <M>(h: Html.H<M>, size = 20) =>
  h.svg.class("icon").attrs(svgAttrs(size)).children(
    h.path.attr("d", "M22 12h-6l-2 3h-4l-2-3H2"),
    h.path.attr(
      "d",
      "M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11Z"
    )
  )
