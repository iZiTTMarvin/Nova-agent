/** 命令展示首行：取第一个非空行并折叠连续空白；完整命令只放 title，不做启发式裁剪。 */
export function commandFirstLine(command: string): string {
  const line = command.split(/\r?\n/).map(part => part.trim()).find(part => part.length > 0) ?? ''
  return line.replace(/\s+/g, ' ')
}