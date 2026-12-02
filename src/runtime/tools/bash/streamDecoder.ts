/**
 * 子进程输出的流式解码。
 * UTF-8 走 TextDecoder，其余码页走 iconv-lite；两者都把跨 chunk 的半个多字节
 * 字符留在解码器内部，保证 chunk 边界不断字。
 */
import iconv from 'iconv-lite'

export interface StreamDecoder {
  push(chunk: Buffer): string
  flush(): string
}

export function createStreamDecoder(encoding: string): StreamDecoder {
  if (encoding === 'utf-8' || !iconv.encodingExists(encoding)) {
    const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true })
    return {
      push: chunk => decoder.decode(chunk, { stream: true }),
      flush: () => decoder.decode()
    }
  }
  const decoder = iconv.getDecoder(encoding)
  return {
    push: chunk => decoder.write(chunk),
    flush: () => decoder.end() ?? ''
  }
}