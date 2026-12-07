import { describe, expect, it } from 'vitest'
import {
  codeUsesStdin,
  isPythonLanguage,
  MAX_PYTHON_CODE_CHARS,
  MAX_PYTHON_STDIN_CHARS,
  MAX_PYTHON_TRACE_STEPS,
  parsePythonRunRequest
} from '../../../src/shared/learning/pythonSandbox'

describe('pythonSandbox contract', () => {
  it('识别 Python 语言别名与标准输入调用', () => {
    expect(isPythonLanguage('python')).toBe(true)
    expect(isPythonLanguage('PY')).toBe(true)
    expect(isPythonLanguage('python3')).toBe(true)
    expect(isPythonLanguage('javascript')).toBe(false)
    expect(isPythonLanguage(null)).toBe(false)

    expect(codeUsesStdin('x = input("n: ")')).toBe(true)
    expect(codeUsesStdin('line = sys.stdin.readline()')).toBe(true)
    expect(codeUsesStdin('print("input_value")')).toBe(false)
  })

  it('校验并收敛运行请求长度、步数与 stdin 边界', () => {
    expect(Number.isInteger(MAX_PYTHON_CODE_CHARS)).toBe(true)
    expect(MAX_PYTHON_CODE_CHARS).toBe(8_000)
    expect(parsePythonRunRequest(null)).toBeNull()
    expect(parsePythonRunRequest({ code: '   ' })).toBeNull()
    expect(parsePythonRunRequest({ code: 'x'.repeat(MAX_PYTHON_CODE_CHARS) })).not.toBeNull()
    expect(parsePythonRunRequest({ code: 'x'.repeat(MAX_PYTHON_CODE_CHARS + 1) })).toBeNull()

    expect(parsePythonRunRequest({ code: 'print(1)', trace: true, maxSteps: 999 })).toEqual({
      code: 'print(1)',
      trace: true,
      maxSteps: MAX_PYTHON_TRACE_STEPS
    })
    expect(parsePythonRunRequest({ code: 'print(1)', maxSteps: 0 })).toEqual({
      code: 'print(1)',
      trace: false,
      maxSteps: 1
    })
    const longStdin = '1\n'.repeat(MAX_PYTHON_STDIN_CHARS)
    const parsedWithStdin = parsePythonRunRequest({ code: 'print(input())', stdin: longStdin })
    expect(parsedWithStdin?.stdin?.length).toBe(MAX_PYTHON_STDIN_CHARS)
  })
})
