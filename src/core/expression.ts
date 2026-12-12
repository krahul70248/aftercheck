/**
 * A tiny, safe evaluator for `pass:` expressions such as
 * `after >= baseline - 0.01` or `new_issues == 0 and regressed_issues <= 1`.
 *
 * No `eval`: the text is tokenised and parsed into a tree. Supported:
 * numbers (`18%` means 0.18), variables, `+ - * /`, comparisons
 * (`< <= > >= == !=`), `and`/`&&`, `or`/`||`, `not`/`!`, parentheses,
 * `true`/`false`, and the functions `abs`, `min`, `max`.
 */

export class ExpressionError extends Error {
  override readonly name = "ExpressionError";
}

type Token =
  | { kind: "number"; value: number }
  | { kind: "ident"; value: string }
  | { kind: "op"; value: string }
  | { kind: "paren"; value: "(" | ")" }
  | { kind: "comma" };

export type ExprNode =
  | { kind: "number"; value: number }
  | { kind: "boolean"; value: boolean }
  | { kind: "variable"; name: string }
  | { kind: "unary"; op: "-" | "not"; operand: ExprNode }
  | { kind: "binary"; op: string; left: ExprNode; right: ExprNode }
  | { kind: "call"; name: string; args: ExprNode[] };

type Value = number | boolean;

const FUNCTIONS: Readonly<Record<string, (args: number[]) => number>> = {
  abs: (args) => Math.abs(expectArity("abs", args, 1)[0] ?? 0),
  min: (args) => Math.min(...expectAtLeast("min", args, 1)),
  max: (args) => Math.max(...expectAtLeast("max", args, 1)),
};

const WORD_OPERATORS: Readonly<Record<string, string>> = { and: "&&", or: "||", not: "!" };
const SYMBOL_OPERATORS = ["<=", ">=", "==", "!=", "&&", "||", "<", ">", "+", "-", "*", "/", "!"];

function expectArity(name: string, args: number[], count: number): number[] {
  if (args.length !== count) throw new ExpressionError(`${name}() takes ${count} argument(s)`);
  return args;
}

function expectAtLeast(name: string, args: number[], count: number): number[] {
  if (args.length < count) throw new ExpressionError(`${name}() needs at least ${count} argument(s)`);
  return args;
}

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < source.length) {
    const char = source[index] ?? "";
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    const numberMatch = /^(\d+(\.\d+)?|\.\d+)(%?)/.exec(source.slice(index));
    if (numberMatch) {
      const raw = finite(Number(numberMatch[1]), "numeric literal");
      tokens.push({ kind: "number", value: numberMatch[3] === "%" ? raw / 100 : raw });
      index += numberMatch[0].length;
      continue;
    }
    const identMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(index));
    if (identMatch) {
      const word = identMatch[0];
      const operator = Object.hasOwn(WORD_OPERATORS, word) ? WORD_OPERATORS[word] : undefined;
      tokens.push(operator ? { kind: "op", value: operator } : { kind: "ident", value: word });
      index += word.length;
      continue;
    }
    if (char === "(" || char === ")") {
      tokens.push({ kind: "paren", value: char });
      index += 1;
      continue;
    }
    if (char === ",") {
      tokens.push({ kind: "comma" });
      index += 1;
      continue;
    }
    const symbol = SYMBOL_OPERATORS.find((op) => source.startsWith(op, index));
    if (symbol) {
      tokens.push({ kind: "op", value: symbol });
      index += symbol.length;
      continue;
    }
    throw new ExpressionError(`Unexpected "${char}" at position ${index + 1}`);
  }
  return tokens;
}

class Parser {
  private position = 0;

  constructor(private readonly tokens: Token[]) {}

  parse(): ExprNode {
    if (this.tokens.length === 0) throw new ExpressionError("The expression is empty");
    const node = this.parseOr();
    if (this.position < this.tokens.length) {
      throw new ExpressionError(`Unexpected ${describe(this.tokens[this.position])}`);
    }
    return node;
  }

  private peekOp(...ops: string[]): string | undefined {
    const token = this.tokens[this.position];
    return token?.kind === "op" && ops.includes(token.value) ? token.value : undefined;
  }

  private parseOr(): ExprNode {
    let left = this.parseAnd();
    while (this.peekOp("||")) {
      this.position += 1;
      left = { kind: "binary", op: "||", left, right: this.parseAnd() };
    }
    return left;
  }

  private parseAnd(): ExprNode {
    let left = this.parseNot();
    while (this.peekOp("&&")) {
      this.position += 1;
      left = { kind: "binary", op: "&&", left, right: this.parseNot() };
    }
    return left;
  }

  private parseNot(): ExprNode {
    if (this.peekOp("!")) {
      this.position += 1;
      return { kind: "unary", op: "not", operand: this.parseNot() };
    }
    return this.parseComparison();
  }

  private parseComparison(): ExprNode {
    const left = this.parseAdditive();
    const op = this.peekOp("<", "<=", ">", ">=", "==", "!=");
    if (!op) return left;
    this.position += 1;
    return { kind: "binary", op, left, right: this.parseAdditive() };
  }

  private parseAdditive(): ExprNode {
    let left = this.parseMultiplicative();
    let op = this.peekOp("+", "-");
    while (op) {
      this.position += 1;
      left = { kind: "binary", op, left, right: this.parseMultiplicative() };
      op = this.peekOp("+", "-");
    }
    return left;
  }

  private parseMultiplicative(): ExprNode {
    let left = this.parseUnary();
    let op = this.peekOp("*", "/");
    while (op) {
      this.position += 1;
      left = { kind: "binary", op, left, right: this.parseUnary() };
      op = this.peekOp("*", "/");
    }
    return left;
  }

  private parseUnary(): ExprNode {
    if (this.peekOp("-")) {
      this.position += 1;
      return { kind: "unary", op: "-", operand: this.parseUnary() };
    }
    return this.parsePrimary();
  }

  private parsePrimary(): ExprNode {
    const token = this.tokens[this.position];
    if (!token) throw new ExpressionError("The expression ends too early");
    this.position += 1;
    if (token.kind === "number") return { kind: "number", value: token.value };
    if (token.kind === "paren" && token.value === "(") {
      const inner = this.parseOr();
      this.expectParen(")");
      return inner;
    }
    if (token.kind === "ident") {
      if (token.value === "true" || token.value === "false") {
        return { kind: "boolean", value: token.value === "true" };
      }
      const next = this.tokens[this.position];
      if (next?.kind === "paren" && next.value === "(") {
        this.position += 1;
        return { kind: "call", name: token.value, args: this.parseArguments() };
      }
      return { kind: "variable", name: token.value };
    }
    throw new ExpressionError(`Unexpected ${describe(token)}`);
  }

  private parseArguments(): ExprNode[] {
    const args: ExprNode[] = [];
    const first = this.tokens[this.position];
    if (first?.kind === "paren" && first.value === ")") {
      this.position += 1;
      return args;
    }
    for (;;) {
      args.push(this.parseOr());
      const token = this.tokens[this.position];
      if (token?.kind === "comma") {
        this.position += 1;
        continue;
      }
      this.expectParen(")");
      return args;
    }
  }

  private expectParen(value: ")"): void {
    const token = this.tokens[this.position];
    if (token?.kind !== "paren" || token.value !== value) {
      throw new ExpressionError(`Expected "${value}"${token ? ` but found ${describe(token)}` : ""}`);
    }
    this.position += 1;
  }
}

function describe(token: Token | undefined): string {
  if (!token) return "end of expression";
  if (token.kind === "comma") return '","';
  return `"${String(token.value)}"`;
}

export function parseExpression(source: string): ExprNode {
  return new Parser(tokenize(source)).parse();
}

/** Every variable name the expression reads, in order of first use. */
export function variablesIn(node: ExprNode): string[] {
  const names = new Set<string>();
  const visit = (current: ExprNode): void => {
    switch (current.kind) {
      case "variable":
        names.add(current.name);
        return;
      case "unary":
        visit(current.operand);
        return;
      case "binary":
        visit(current.left);
        visit(current.right);
        return;
      case "call":
        current.args.forEach(visit);
        return;
      case "number":
      case "boolean":
        return;
      default: {
        const never: never = current;
        throw new ExpressionError(`Unhandled node ${String(never)}`);
      }
    }
  };
  visit(node);
  return [...names];
}

function finite(value: number, context: string): number {
  if (!Number.isFinite(value)) throw new ExpressionError("Non-finite number in " + context);
  return value;
}

function asNumber(value: Value, context: string): number {
  if (typeof value !== "number") throw new ExpressionError(`${context} needs a number, not true/false`);
  return value;
}

function asBoolean(value: Value, context: string): boolean {
  if (typeof value !== "boolean") throw new ExpressionError(`${context} needs a comparison, not a number`);
  return value;
}

function evaluateNode(node: ExprNode, vars: Readonly<Record<string, number>>): Value {
  switch (node.kind) {
    case "number":
    case "boolean":
      return node.value;
    case "variable": {
      const value = Object.hasOwn(vars, node.name) ? vars[node.name] : undefined;
      if (value === undefined) {
        const known = Object.keys(vars).toSorted().join(", ") || "none";
        throw new ExpressionError(`Unknown value "${node.name}". Available: ${known}`);
      }
      return finite(value, node.name);
    }
    case "unary": {
      const operand = evaluateNode(node.operand, vars);
      return node.op === "-" ? -asNumber(operand, "-") : !asBoolean(operand, "not");
    }
    case "call": {
      const fn = Object.hasOwn(FUNCTIONS, node.name) ? FUNCTIONS[node.name] : undefined;
      if (!fn) throw new ExpressionError(`Unknown function "${node.name}". Available: abs, min, max`);
      return fn(node.args.map((arg) => asNumber(evaluateNode(arg, vars), `${node.name}()`)));
    }
    case "binary":
      return evaluateBinary(node.op, node.left, node.right, vars);
    default: {
      const never: never = node;
      throw new ExpressionError(`Unhandled node ${String(never)}`);
    }
  }
}

function evaluateBinary(
  op: string,
  leftNode: ExprNode,
  rightNode: ExprNode,
  vars: Readonly<Record<string, number>>,
): Value {
  if (op === "&&" || op === "||") {
    const left = asBoolean(evaluateNode(leftNode, vars), op);
    if (op === "&&" && !left) return false;
    if (op === "||" && left) return true;
    return asBoolean(evaluateNode(rightNode, vars), op);
  }
  const left = evaluateNode(leftNode, vars);
  const right = evaluateNode(rightNode, vars);
  if (op === "==" || op === "!=") {
    if (typeof left !== typeof right) throw new ExpressionError(`${op} compares two numbers or two true/false values`);
    const equal = typeof left === "number" && typeof right === "number" ? Math.abs(left - right) < 1e-9 : left === right;
    return op === "==" ? equal : !equal;
  }
  const a = asNumber(left, op);
  const b = asNumber(right, op);
  switch (op) {
    case "+":
      return finite(a + b, "+");
    case "-":
      return finite(a - b, "-");
    case "*":
      return finite(a * b, "*");
    case "/":
      if (b === 0) throw new ExpressionError("Division by zero (is a baseline 0?)");
      return finite(a / b, "/");
    case "<":
      return a < b;
    case "<=":
      return a <= b;
    case ">":
      return a > b;
    case ">=":
      return a >= b;
    default:
      throw new ExpressionError(`Unknown operator "${op}"`);
  }
}

/** Evaluates a pass expression. It must produce true or false. */
export function evaluatePass(source: string, vars: Readonly<Record<string, number>>): boolean {
  const result = evaluateNode(parseExpression(source), vars);
  if (typeof result !== "boolean") {
    throw new ExpressionError(`"${source}" gives a number; a pass expression needs a comparison such as "x >= 1"`);
  }
  return result;
}
