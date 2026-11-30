import { Fragment, memo, useContext, useMemo, useState, type ReactNode } from 'react';
import { Platform, Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { Text } from './ui-text';
import { colors, onThemeChange, spacing, radius } from './theme';
import { MineBubble, MineBubbleContext, useMineBubble } from './bubble-ink';
import { isSafeMarkdownUrl, parseInline, parseMarkdownBlocks, type InlineNode } from './markdown-model';
import { foldCode, foldLabel } from './markdown-code-fold';
import { foldLongMessage, longMessageFoldLabel } from './markdown-message-fold';
import { useTranslation } from './i18n-react';
import { gridCellWidth, listIndent, markdownLayout } from './bubble-layout';
import { openExternal } from './open-external';
import { stackedRows, reportTableLayout } from './table-layout';

export async function openMarkdownUrl(url: string) {
  if (!isSafeMarkdownUrl(url)) return;
  await openExternal(url);
}

// 行内解析在 markdown-model.ts 的 parseInline(纯函数、有测试):裸链接 / 行内代码 / [文字](链接) 是原子段,
// 里面的 `_`、`*` 一个都不当记号;`_` 遵守 CommonMark 词内规则(snake_case 原样)。
function LinkText({ url, label }: { url: string; label: string }) {
  const styles = useMd();
  const safe = isSafeMarkdownUrl(url);
  return <Text accessibilityRole={safe ? 'link' : undefined} style={safe ? styles.link : undefined} onPress={safe ? (event) => { event.stopPropagation(); void openMarkdownUrl(url).catch(() => {}); } : undefined}>{label}</Text>;
}

function InlineNodes({ nodes }: { nodes: InlineNode[] }) {
  const styles = useMd();
  return <>{nodes.map((node, key) => {
    if (node.kind === 'text') return <Fragment key={key}>{node.text}</Fragment>;
    if (node.kind === 'code') return <Text key={key} style={styles.inlineCode}>{node.text}</Text>;
    if (node.kind === 'link' || node.kind === 'autolink') return <LinkText key={key} url={node.url} label={node.text} />;
    if (node.kind === 'strong') return <Text key={key} style={styles.strong}><InlineNodes nodes={node.children} /></Text>;
    return <Text key={key} style={styles.em}><InlineNodes nodes={node.children} /></Text>;
  })}</>;
}

function Inline({ text }: { text: string }) {
  return <InlineNodes nodes={parseInline(text)} />;
}

// 安卓:inverted FlatList 里嵌套横向 ScrollView 会把代码块/表格撑成看不见文字的整屏高气泡(2026-09-12 社区截图),
// 原生端一律不嵌套滚动、直接换行;web/桌面保留横向滚动(那边没有 inverted 变换)。
const NATIVE = Platform.OS !== 'web';
function WideBlock({ style, children }: { style: any; children: ReactNode }) {
  return NATIVE ? <View style={style}>{children}</View> : <ScrollView horizontal style={style}>{children}</ScrollView>;
}

// 源码行号挂到渲染元素上(web:dataSet → data-md-line / data-md-end)。只有规则文件阅读模式传
// sourceLines 才挂;聊天里 on=false,一个属性都不多。
type Src = (start?: number, end?: number) => object;
const NO_SRC: Src = () => ({});
const WITH_SRC: Src = (start, end) => (start == null ? {} : ({ dataSet: { mdLine: String(start), mdEnd: String(end ?? start) } } as object));

// 表格三种布局(table-layout.ts):web 横向滚动网格;原生 ≤2 列自适应网格;原生 ≥3 列每行一张卡。
// rootProps:挂在表格最外层元素上(规则文件原生阅读区用它报块布局)。
function TableBlock({ rows, rowLines, src = NO_SRC, rootProps, width, mouse = false }: { rows: string[][]; rowLines?: number[]; src?: Src; rootProps?: object; width?: number; mouse?: boolean }) {
  const styles = useMd();
  const columns = rows.reduce((max, row) => Math.max(max, row.length), 0);
  const layout = reportTableLayout(columns, width, mouse, NATIVE);
  if (layout === 'stacked') {
    return (
      <View testID="report-table-stacked" style={styles.tableStack} {...rootProps}>
        {stackedRows(rows).map((cells, rowIndex) => (
          <View key={rowIndex} style={styles.tableCard} {...src(rowLines?.[rowIndex + 1])}>
            {cells.map((cell, cellIndex) => (
              // One Text, label as a span: a label / value flex row inside the shrink-to-fit bubble gets its
              // height negotiated at a different width than it is drawn at (bubble-layout.ts).
              <Text key={cellIndex} style={styles.text}><Text style={styles.tableCardLabel}>{cell.label}：</Text><Inline text={cell.value} /></Text>
            ))}
          </View>
        ))}
      </View>
    );
  }
  const cellStyle = layout === 'grid-scroll' ? styles.tableCell : [styles.tableCellFlex, gridCellWidth(columns)];
  const Grid = layout === 'grid-scroll' ? WideBlock : View;
  const grid = (
    <Grid style={[styles.table, width !== undefined && { width }]}>
      <View>
        {rows.map((row, rowIndex) => (
          <View key={rowIndex} style={[styles.tableRow, rowIndex === 0 && styles.tableHead]} {...src(rowLines?.[rowIndex])}>
            {row.map((cell, cellIndex) => (
              <Text key={cellIndex} style={[styles.text, cellStyle, rowIndex === 0 && styles.strong]}><Inline text={cell} /></Text>
            ))}
          </View>
        ))}
      </View>
    </Grid>
  );
  return rootProps && Object.keys(rootProps).length ? <View {...rootProps}>{grid}</View> : grid;
}

function CodeBlock({ text, srcProps }: { text: string; srcProps?: object }) {
  const styles = useMd();
  const [expanded, setExpanded] = useState(false);
  const fold = foldCode(text, expanded);
  const label = foldLabel(fold, expanded);
  return (
    <View style={styles.code} {...srcProps}>
      {NATIVE
        ? <Text selectable style={styles.codeText}>{fold.shown}</Text>
        : <ScrollView horizontal><Text selectable style={styles.codeText}>{fold.shown}</Text></ScrollView>}
      {label ? (
        <Pressable onPress={() => setExpanded((v) => !v)} hitSlop={8}>
          <Text style={styles.foldToggle}>{label}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}

// onHeadingLayout:第 n 个标题(全文序号,0 起)相对本组件顶部的 y —— 规则文件全屏目录靠它滚到标题。
// sourceLines:每个块(列表逐项、表格逐行)挂上它在原文里的行号,规则文件阅读模式双击跳源码用。
// onBlockLayout:原生端的同一件事(没有 DOM、读不到 data-md-line):顶层块和列表项各报一次 onLayout,
// 带行号;列表项的 y 相对所在列表(parent)。node-rules-view.ts resolveBlockRects / blockAtY 用它按手指位置找块。
// 都不传就和以前一样,聊天里不多挂 onLayout、不多挂属性。
export type MarkdownBlockLayout = { id: string; parent?: string; start: number; end: number; y: number; height: number };
function MarkdownMessage({ children, onHeadingLayout, sourceLines, onBlockLayout, renderImage, tone, contentWidth, mouse, foldLong }: {
  contentWidth?: number; mouse?: boolean;
  children: string;
  /** 'mine' = 画在「我发出的」气泡里(#545):字 / 链接用 onBubbleMine / linkOnBubbleMine。 */
  tone?: 'mine'; onHeadingLayout?: (index: number, y: number) => void; sourceLines?: boolean; onBlockLayout?: (layout: MarkdownBlockLayout) => void;
  /** 任务描述:独占一行的 `![名字](/api/files/<id>)` 交给调用方画(带鉴权下载、点开看大图)。不传 = 和聊天一样当文字。 */
  renderImage?: (image: { alt: string; fileId: string; url: string }, key: number) => ReactNode;
  /** 聊天气泡可选：超过 LONG_MESSAGE_CHARS 时默认折叠，点「展开全文」再解析完整 Markdown，防止单条 98KB 历史消息卡死主线程。 */
  foldLong?: boolean;
}) {
  useTranslation();
  const [longExpanded, setLongExpanded] = useState(false);
  const longFold = useMemo(
    () => (foldLong ? foldLongMessage(children, longExpanded) : null),
    [foldLong, children, longExpanded],
  );
  const shownText = longFold ? longFold.shown : children;
  const longToggleLabel = longFold ? longMessageFoldLabel(longFold, longExpanded) : null;
  const hubImages = !!renderImage;
  const blocks = useMemo(() => parseMarkdownBlocks(shownText, { hubImages }), [shownText, hubImages]);
  let headingIndex = 0;
  const src = sourceLines ? WITH_SRC : NO_SRC;
  // 报块布局的 onLayout;没有 onBlockLayout 或块没有行号时返回空对象(一个属性都不多挂)。
  const lay = (id: string, start?: number, end?: number, parent?: string) => (onBlockLayout && start != null
    ? { onLayout: (event: any) => { const { y, height } = event.nativeEvent.layout; onBlockLayout({ id, parent, start, end: end ?? start, y, height }); } }
    : {});
  const inMineBubble = useMineBubble();
  const mine = tone === 'mine' || inMineBubble;
  const styles = mine ? mineStyles : globalStyles();
  return (
    <MineBubble value={mine}>
    <View style={styles.root}>
      {blocks.map((block, index) => {
        const id = `b${index}`;
        if (block.kind === 'rule') return <View key={index} style={styles.rule} {...src(block.line, block.endLine)} {...lay(id, block.line, block.endLine)} />;
        if (block.kind === 'image') return renderImage ? renderImage(block, index) : null;
        if (block.kind === 'heading') {
          const nth = headingIndex++;
          const report = lay(id, block.line, block.endLine) as { onLayout?: (event: any) => void };
          const onLayout = onHeadingLayout || report.onLayout ? (event: any) => { if (onHeadingLayout) onHeadingLayout(nth, event.nativeEvent.layout.y); report.onLayout?.(event); } : undefined;
          return <Text key={index} {...src(block.line, block.endLine)} onLayout={onLayout} style={[styles.text, styles.heading, { fontSize: Math.max(15, 20 - block.level) }]}><Inline text={block.text} /></Text>;
        }
        if (block.kind === 'list') {
          const indent = listIndent(block.items.length, block.ordered);
          return <View key={index} style={styles.block} {...lay(id, block.line, block.endLine)}>{block.items.map((item, itemIndex) => <View key={itemIndex} style={[styles.listRow, indent.row]} {...src(block.itemLines?.[itemIndex])} {...lay(`${id}.${itemIndex}`, block.itemLines?.[itemIndex], block.itemLines?.[itemIndex], id)}><Text style={[styles.marker, indent.marker]} numberOfLines={1}>{block.ordered ? `${itemIndex + 1}.` : '•'}</Text><Text style={[styles.text, styles.listText]}><Inline text={item} /></Text></View>)}</View>;
        }
        if (block.kind === 'quote') return <View key={index} style={styles.quote} {...src(block.line, block.endLine)} {...lay(id, block.line, block.endLine)}><Text style={styles.text}><Inline text={block.text} /></Text></View>;
        if (block.kind === 'code') return <CodeBlock key={index} text={block.text} srcProps={{ ...src(block.line, block.endLine), ...lay(id, block.line, block.endLine) }} />;
        if (block.kind === 'table') return <TableBlock key={index} rows={block.rows} rowLines={block.rowLines} width={contentWidth} mouse={mouse} src={src} rootProps={lay(id, block.line, block.endLine)} />;
        return <Text key={index} {...src(block.line, block.endLine)} {...lay(id, block.line, block.endLine)} style={[styles.text, styles.block]}><Inline text={block.text} /></Text>;
      })}
      {longToggleLabel ? (
        <Pressable
          onPress={(event) => { event.stopPropagation?.(); setLongExpanded((v) => !v); }}
          hitSlop={8}
          accessibilityRole="button"
          testID="markdown-long-fold-toggle"
        >
          <Text style={styles.foldToggle}>{longToggleLabel}</Text>
        </Pressable>
      ) : null}
    </View>
    </MineBubble>
  );
}
export default memo(MarkdownMessage);

// 长串(hash、URL、路径、行内代码)没有可断点时会把整行撑出气泡(2026-09-24 Vincent 截图)。
// web/桌面:允许在任意位置断行;原生端 Text 本来就按字符换行,不需要。
export const WRAP_ANYWHERE = Platform.OS === 'web' ? ({ overflowWrap: 'anywhere', wordBreak: 'break-word' } as any) : {};

// Layout (flex / widths / padding) lives in bubble-layout.ts so bubble-layout.test.ts can run it
// through Yoga; this file adds the paint. 🔴 No `flexBasis: 0` / `flex: n` in here (see there).
const makeStyles = (L = markdownLayout(), ink?: { text: string; link: string }) => StyleSheet.create({
  root: L.root,
  text: { color: ink?.text ?? colors.text, fontSize: 14, lineHeight: 21, ...WRAP_ANYWHERE },
  block: L.block,
  heading: { fontWeight: '600', ...L.heading },
  strong: { fontWeight: '600' },
  em: { fontStyle: 'italic' },
  // 我发出的实底气泡里:行内代码用气泡字色 + 半透明白底(深浅主题下都是同一块浅一档的蓝),不再是一块输入框底色。
  inlineCode: { color: ink?.text ?? colors.text, backgroundColor: ink ? 'rgba(255,255,255,0.18)' : colors.inputBg, fontFamily: 'monospace', fontSize: 13, ...WRAP_ANYWHERE },
  rule: { height: StyleSheet.hairlineWidth, backgroundColor: colors.border, alignSelf: 'stretch' },
  link: { color: ink?.link ?? colors.accent, textDecorationLine: 'underline' },
  listRow: L.listRow,
  marker: { color: ink?.text ?? colors.textSecondary, fontSize: 14, lineHeight: 21, textAlign: 'right', ...L.marker },
  listText: L.listText,
  quote: { borderLeftColor: ink?.text ?? colors.textMuted, opacity: 0.9, ...L.quote },
  code: { backgroundColor: colors.inputBg, borderRadius: radius.item, ...L.code },
  codeText: { color: colors.text, fontFamily: 'monospace', fontSize: 12, lineHeight: 18 },
  foldToggle: { color: ink?.link ?? colors.accent, fontSize: 12, marginTop: spacing.xs },
  table: { borderColor: colors.border, borderRadius: radius.item, overflow: 'hidden', ...L.table },
  tableRow: L.tableRow,
  tableHead: { backgroundColor: colors.inputBg },
  tableCell: { width: 150, paddingHorizontal: spacing.sm, paddingVertical: spacing.xs, borderRightWidth: 1, borderBottomWidth: 1, borderColor: colors.border },
  // 原生 ≤2 列:列宽随气泡走,不再定宽 150 撑出屏幕
  tableCellFlex: { borderColor: colors.border, ...L.tableCellFlex },
  // 原生 ≥3 列:每行一张卡,「表头: 值」逐行
  tableStack: L.tableStack,
  tableCard: { borderBottomWidth: StyleSheet.hairlineWidth, borderColor: colors.border, paddingVertical: spacing.xs, gap: 2 },
  tableCardLabel: { color: ink?.text ?? colors.textMuted, fontSize: 12 },
});

// #545:「我发出的」气泡是实底蓝,里面的字和链接改用 onBubbleMine / linkOnBubbleMine。
const mineInk = () => ({ text: colors.onBubbleMine, link: colors.linkOnBubbleMine });
let styles = makeStyles();
let mineStyles = makeStyles(markdownLayout(), mineInk());
onThemeChange(() => { styles = makeStyles(); mineStyles = makeStyles(markdownLayout(), mineInk()); });
const globalStyles = () => styles;
const useMd = () => (useContext(MineBubbleContext) ? mineStyles : styles);
