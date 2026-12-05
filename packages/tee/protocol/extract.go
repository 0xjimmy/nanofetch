package protocol

import (
	"encoding/json"
	"fmt"
	"math/big"
	"strconv"
	"strings"
	"unicode"
)

const MaxExprSteps = 16384

// ParseExactDecimal converts a JSON string or integer token into a scaled *big.Int (`value * 10^scale`).
// Missing fractional digits are padded with zeros; nonzero fractional digits past `scale` are rejected.
func ParseExactDecimal(val any, scale int) (*big.Int, error) {
	if scale < 0 || scale > 38 {
		return nil, NewStageError("transform", "invalid_scale", fmt.Sprintf("unsupported decimal scale %d", scale))
	}
	var raw string
	switch v := val.(type) {
	case string:
		raw = v
	case json.Number:
		raw = string(v)
	case int64:
		raw = strconv.FormatInt(v, 10)
	case int:
		raw = strconv.Itoa(v)
	default:
		return nil, NewStageError("transform", "wrong_type", fmt.Sprintf("dec() requires decimal string or integer, got %T", val))
	}

	if len(raw) > 256 {
		return nil, NewStageError("transform", "overflow", "decimal exceeds arithmetic limit")
	}
	if raw == "" || strings.TrimSpace(raw) != raw {
		return nil, NewStageError("transform", "wrong_type", fmt.Sprintf("invalid decimal literal %q", raw))
	}
	neg := false
	s := raw
	if strings.HasPrefix(s, "-") {
		neg = true
		s = s[1:]
	} else if strings.HasPrefix(s, "+") {
		return nil, NewStageError("transform", "wrong_type", "leading '+' not allowed in decimal literal")
	}
	if s == "" || strings.ContainsAny(s, "eE") {
		return nil, NewStageError("transform", "wrong_type", fmt.Sprintf("scientific or empty decimal %q rejected", raw))
	}

	parts := strings.Split(s, ".")
	if len(parts) > 2 || parts[0] == "" || (len(parts) == 2 && parts[1] == "") {
		return nil, NewStageError("transform", "wrong_type", fmt.Sprintf("malformed decimal %q", raw))
	}
	intPart := parts[0]
	fracPart := ""
	if len(parts) == 2 {
		fracPart = parts[1]
	}
	for i := 0; i < len(intPart); i++ {
		if intPart[i] < '0' || intPart[i] > '9' {
			return nil, NewStageError("transform", "wrong_type", fmt.Sprintf("non-digit in decimal %q", raw))
		}
	}
	for i := 0; i < len(fracPart); i++ {
		if fracPart[i] < '0' || fracPart[i] > '9' {
			return nil, NewStageError("transform", "wrong_type", fmt.Sprintf("non-digit in decimal %q", raw))
		}
	}

	if len(fracPart) > scale {
		for i := scale; i < len(fracPart); i++ {
			if fracPart[i] != '0' {
				return nil, NewStageError("transform", "inexact_decimal", fmt.Sprintf("decimal %q has nonzero digits past scale %d", raw, scale))
			}
		}
		fracPart = fracPart[:scale]
	} else if len(fracPart) < scale {
		fracPart += strings.Repeat("0", scale-len(fracPart))
	}

	combined := intPart + fracPart
	out, ok := new(big.Int).SetString(combined, 10)
	if !ok {
		return nil, NewStageError("transform", "wrong_type", fmt.Sprintf("failed to parse decimal %q", raw))
	}
	if neg && out.Sign() != 0 {
		out.Neg(out)
	}
	return out, nil
}

// DivHalfEven computes `num / den` rounded to nearest integer, ties to even, rejecting den == 0.
func DivHalfEven(num, den *big.Int) (*big.Int, error) {
	if den.Sign() == 0 {
		return nil, NewStageError("transform", "division_by_zero", "division by zero in div_half_even")
	}
	negResult := (num.Sign() < 0) != (den.Sign() < 0)
	absNum := new(big.Int).Abs(num)
	absDen := new(big.Int).Abs(den)

	q, r := new(big.Int).QuoRem(absNum, absDen, new(big.Int))
	twoR := new(big.Int).Lsh(r, 1)
	cmp := twoR.Cmp(absDen)
	if cmp > 0 || (cmp == 0 && q.Bit(0) == 1) {
		q.Add(q, big.NewInt(1))
	}
	if negResult && q.Sign() != 0 {
		q.Neg(q)
	}
	return q, nil
}

func toBigInt(val any) (*big.Int, error) {
	switch v := val.(type) {
	case *big.Int:
		if v.BitLen() > 256 {
			return nil, NewStageError("transform", "overflow", "integer exceeds arithmetic limit")
		}
		return new(big.Int).Set(v), nil
	case int64:
		return big.NewInt(v), nil
	case int:
		return big.NewInt(int64(v)), nil
	case uint64:
		return new(big.Int).SetUint64(v), nil
	case json.Number:
		s := string(v)
		if len(s) > 79 {
			return nil, NewStageError("transform", "overflow", "integer exceeds arithmetic limit")
		}
		if strings.ContainsAny(s, ".eE") {
			return nil, NewStageError("transform", "wrong_type", fmt.Sprintf("expected integer, got %q", s))
		}
		b, ok := new(big.Int).SetString(s, 10)
		if !ok {
			return nil, NewStageError("transform", "wrong_type", fmt.Sprintf("invalid integer %q", s))
		}
		return b, nil
	default:
		return nil, NewStageError("transform", "wrong_type", fmt.Sprintf("expected integer, got %T", val))
	}
}

// Lexer & bounded recursive-descent evaluator for NanoFetch expressions.
type exprTokKind int

const (
	tokEOF exprTokKind = iota
	tokDollar
	tokDot
	tokComma
	tokLParen
	tokRParen
	tokLBrack
	tokRBrack
	tokPlus
	tokMinus
	tokStar
	tokEqEq
	tokIdent
	tokInt
	tokStr
)

type exprTok struct {
	kind exprTokKind
	text string
}

func lexExpr(src string) ([]exprTok, error) {
	if strings.TrimSpace(src) == "" || len(src) > 4096 {
		return nil, NewStageError("input", "invalid_policy", "expression must contain 1 to 4096 bytes")
	}
	var toks []exprTok
	for i := 0; i < len(src); {
		c := src[i]
		if c == ' ' || c == '\t' || c == '\r' || c == '\n' {
			i++
			continue
		}
		switch c {
		case '$':
			if i+1 < len(src) && (src[i+1] == '_' || unicode.IsLetter(rune(src[i+1]))) {
				return nil, NewStageError("input", "invalid_policy", "fixed policies have no request parameters")
			}
			toks = append(toks, exprTok{kind: tokDollar, text: "$"})
			i++
		case '.':
			toks = append(toks, exprTok{kind: tokDot, text: "."})
			i++
		case ',':
			toks = append(toks, exprTok{kind: tokComma, text: ","})
			i++
		case '(':
			toks = append(toks, exprTok{kind: tokLParen, text: "("})
			i++
		case ')':
			toks = append(toks, exprTok{kind: tokRParen, text: ")"})
			i++
		case '[':
			toks = append(toks, exprTok{kind: tokLBrack, text: "["})
			i++
		case ']':
			toks = append(toks, exprTok{kind: tokRBrack, text: "]"})
			i++
		case '+':
			toks = append(toks, exprTok{kind: tokPlus, text: "+"})
			i++
		case '-':
			toks = append(toks, exprTok{kind: tokMinus, text: "-"})
			i++
		case '*':
			toks = append(toks, exprTok{kind: tokStar, text: "*"})
			i++
		case '=':
			if i+1 < len(src) && src[i+1] == '=' {
				toks = append(toks, exprTok{kind: tokEqEq, text: "=="})
				i += 2
			} else {
				return nil, NewStageError("input", "invalid_policy", "unexpected '=' in expression")
			}
		case '"':
			j := i + 1
			for j < len(src) && src[j] != '"' {
				if src[j] == '\\' {
					j++
				}
				j++
			}
			if j >= len(src) {
				return nil, NewStageError("input", "invalid_policy", "unterminated string in expression")
			}
			unq, err := strconv.Unquote(src[i : j+1])
			if err != nil {
				return nil, NewStageError("input", "invalid_policy", "invalid string literal in expression")
			}
			toks = append(toks, exprTok{kind: tokStr, text: unq})
			i = j + 1
		default:
			if c >= '0' && c <= '9' {
				j := i
				for j < len(src) && src[j] >= '0' && src[j] <= '9' {
					j++
				}
				toks = append(toks, exprTok{kind: tokInt, text: src[i:j]})
				i = j
				continue
			}
			if unicode.IsLetter(rune(c)) || c == '_' {
				j := i
				for j < len(src) && (unicode.IsLetter(rune(src[j])) || unicode.IsDigit(rune(src[j])) || src[j] == '_') {
					j++
				}
				toks = append(toks, exprTok{kind: tokIdent, text: src[i:j]})
				i = j
				continue
			}
			return nil, NewStageError("input", "invalid_policy", fmt.Sprintf("unexpected character %q in expression", c))
		}
	}
	toks = append(toks, exprTok{kind: tokEOF})
	return toks, nil
}

type EvalEnv struct {
	Root     any
	Current  any // set inside find_index predicates for `.field`
	HasCur   bool
	Bindings map[string]any
	Steps    int
}

func (e *EvalEnv) tick() error {
	e.Steps++
	if e.Steps > MaxExprSteps {
		return NewStageError("transform", "step_limit", "expression exceeded max evaluation steps")
	}
	return nil
}

type exprParser struct {
	toks []exprTok
	pos  int
}

func (p *exprParser) peek() exprTok { return p.toks[p.pos] }
func (p *exprParser) next() exprTok {
	t := p.toks[p.pos]
	if p.pos < len(p.toks)-1 {
		p.pos++
	}
	return t
}

func EvalExpr(src string, env *EvalEnv) (any, error) {
	toks, err := lexExpr(src)
	if err != nil {
		return nil, err
	}
	p := &exprParser{toks: toks}
	val, err := p.evalEq(env)
	if err != nil {
		return nil, err
	}
	if p.peek().kind != tokEOF {
		return nil, NewStageError("input", "invalid_policy", fmt.Sprintf("unexpected token %q in expression %q", p.peek().text, src))
	}
	return val, nil
}

func (p *exprParser) evalEq(env *EvalEnv) (any, error) {
	left, err := p.evalAdd(env)
	if err != nil {
		return nil, err
	}
	if p.peek().kind == tokEqEq {
		p.next()
		if err := env.tick(); err != nil {
			return nil, err
		}
		right, err := p.evalAdd(env)
		if err != nil {
			return nil, err
		}
		return typedEqual(left, right), nil
	}
	return left, nil
}

// typedEqual compares strings with strings, bools with bools, and integers with integers
// without coercing string `"7"` to integer `7`.
func typedEqual(a, b any) bool {
	if sa, okA := a.(string); okA {
		sb, okB := b.(string)
		return okB && sa == sb
	}
	if ba, okA := a.(bool); okA {
		bb, okB := b.(bool)
		return okB && ba == bb
	}
	ia, errA := toBigInt(a)
	ib, errB := toBigInt(b)
	if errA == nil && errB == nil {
		return ia.Cmp(ib) == 0
	}
	return false
}

func (p *exprParser) evalAdd(env *EvalEnv) (any, error) {
	left, err := p.evalMul(env)
	if err != nil {
		return nil, err
	}
	for p.peek().kind == tokPlus || p.peek().kind == tokMinus {
		op := p.next().kind
		if err := env.tick(); err != nil {
			return nil, err
		}
		right, err := p.evalMul(env)
		if err != nil {
			return nil, err
		}
		la, err := toBigInt(left)
		if err != nil {
			return nil, err
		}
		rb, err := toBigInt(right)
		if err != nil {
			return nil, err
		}
		if op == tokPlus {
			left = new(big.Int).Add(la, rb)
		} else {
			left = new(big.Int).Sub(la, rb)
		}
	}
	return left, nil
}

func (p *exprParser) evalMul(env *EvalEnv) (any, error) {
	left, err := p.evalUnary(env)
	if err != nil {
		return nil, err
	}
	for p.peek().kind == tokStar {
		p.next()
		if err := env.tick(); err != nil {
			return nil, err
		}
		right, err := p.evalUnary(env)
		if err != nil {
			return nil, err
		}
		la, err := toBigInt(left)
		if err != nil {
			return nil, err
		}
		rb, err := toBigInt(right)
		if err != nil {
			return nil, err
		}
		left = new(big.Int).Mul(la, rb)
	}
	return left, nil
}

func (p *exprParser) evalUnary(env *EvalEnv) (any, error) {
	if p.peek().kind == tokMinus {
		p.next()
		if err := env.tick(); err != nil {
			return nil, err
		}
		v, err := p.evalUnary(env)
		if err != nil {
			return nil, err
		}
		bi, err := toBigInt(v)
		if err != nil {
			return nil, err
		}
		return bi.Neg(bi), nil
	}
	return p.evalPostfix(env)
}

func (p *exprParser) evalPostfix(env *EvalEnv) (any, error) {
	cur, err := p.evalPrimary(env)
	if err != nil {
		return nil, err
	}
	for {
		switch p.peek().kind {
		case tokDot:
			p.next()
			if err := env.tick(); err != nil {
				return nil, err
			}
			t := p.next()
			switch t.kind {
			case tokIdent:
				obj, ok := cur.(map[string]any)
				if !ok {
					return nil, NewStageError("transform", "wrong_type", fmt.Sprintf("cannot read field .%s on %T", t.text, cur))
				}
				nextVal, exists := obj[t.text]
				if !exists || nextVal == nil {
					return nil, NewStageError("transform", "field_missing", fmt.Sprintf("missing JSON field %q", t.text))
				}
				cur = nextVal
			case tokInt:
				idx, err := strconv.Atoi(t.text)
				if err != nil || idx < 0 {
					return nil, NewStageError("transform", "wrong_type", "invalid numeric index")
				}
				arr, ok := cur.([]any)
				if !ok {
					return nil, NewStageError("transform", "wrong_type", fmt.Sprintf("cannot index .%d on %T", idx, cur))
				}
				if idx >= len(arr) {
					return nil, NewStageError("transform", "field_missing", fmt.Sprintf("array index %d out of range (len=%d)", idx, len(arr)))
				}
				cur = arr[idx]
			default:
				return nil, NewStageError("input", "invalid_policy", "expected field or index after '.'")
			}

		case tokLBrack:
			p.next()
			if err := env.tick(); err != nil {
				return nil, err
			}
			idxVal, err := p.evalAdd(env)
			if err != nil {
				return nil, err
			}
			if p.next().kind != tokRBrack {
				return nil, NewStageError("input", "invalid_policy", "missing closing ']'")
			}
			bi, err := toBigInt(idxVal)
			if err != nil || !bi.IsInt64() || bi.Sign() < 0 {
				return nil, NewStageError("transform", "wrong_type", "array index must be non-negative integer")
			}
			idx := int(bi.Int64())
			arr, ok := cur.([]any)
			if !ok {
				return nil, NewStageError("transform", "wrong_type", fmt.Sprintf("cannot index [%d] on %T", idx, cur))
			}
			if idx >= len(arr) {
				return nil, NewStageError("transform", "field_missing", fmt.Sprintf("array index %d out of range (len=%d)", idx, len(arr)))
			}
			cur = arr[idx]

		default:
			return cur, nil
		}
	}
}

func (p *exprParser) evalPrimary(env *EvalEnv) (any, error) {
	if err := env.tick(); err != nil {
		return nil, err
	}
	t := p.next()
	switch t.kind {
	case tokLParen:
		v, err := p.evalEq(env)
		if err != nil {
			return nil, err
		}
		if p.next().kind != tokRParen {
			return nil, NewStageError("input", "invalid_policy", "missing closing ')'")
		}
		return v, nil

	case tokDollar:
		if p.peek().kind == tokIdent {
			return nil, NewStageError("input", "invalid_policy", "fixed policies have no request parameters")
		}
		return env.Root, nil

	case tokDot:
		if !env.HasCur {
			return nil, NewStageError("input", "invalid_policy", "leading '.' only valid inside find_index predicate")
		}
		// Rewind one token so evalPostfix processes `.field` on env.Current.
		p.pos--
		return env.Current, nil

	case tokInt:
		bi, ok := new(big.Int).SetString(t.text, 10)
		if !ok {
			return nil, NewStageError("input", "invalid_policy", fmt.Sprintf("invalid integer %q", t.text))
		}
		return bi, nil

	case tokStr:
		return t.text, nil

	case tokIdent:
		if t.text == "true" {
			return true, nil
		}
		if t.text == "false" {
			return false, nil
		}
		if p.peek().kind == tokLParen {
			return p.evalCall(t.text, env)
		}
		val, ok := env.Bindings[t.text]
		if !ok {
			return nil, NewStageError("input", "invalid_policy", fmt.Sprintf("unknown binding %q", t.text))
		}
		return val, nil

	default:
		return nil, NewStageError("input", "invalid_policy", fmt.Sprintf("unexpected token %q", t.text))
	}
}

func (p *exprParser) evalCall(fn string, env *EvalEnv) (any, error) {
	p.next() // consume '('
	switch fn {
	case "select_one":
		arrVal, err := p.evalEq(env)
		if err != nil {
			return nil, err
		}
		if p.next().kind != tokRParen {
			return nil, NewStageError("input", "invalid_policy", "select_one expects 1 argument")
		}
		arr, ok := arrVal.([]any)
		if !ok {
			return nil, NewStageError("transform", "wrong_type", "select_one target is not a JSON array")
		}
		if len(arr) != 1 {
			return nil, NewStageError("transform", "match_count", fmt.Sprintf("select_one requires length 1, got %d", len(arr)))
		}
		return arr[0], nil

	case "find_index":
		arrVal, err := p.evalEq(env)
		if err != nil {
			return nil, err
		}
		if p.next().kind != tokComma {
			return nil, NewStageError("input", "invalid_policy", "find_index expects 2 arguments")
		}
		// Capture predicate tokens until matching ')'.
		predStart := p.pos
		depth := 1
		for depth > 0 {
			tk := p.next()
			if tk.kind == tokEOF {
				return nil, NewStageError("input", "invalid_policy", "unclosed find_index call")
			}
			if tk.kind == tokLParen {
				depth++
			} else if tk.kind == tokRParen {
				depth--
			}
		}
		predEnd := p.pos - 1
		predToks := append([]exprTok{}, p.toks[predStart:predEnd]...)
		predToks = append(predToks, exprTok{kind: tokEOF})

		arr, ok := arrVal.([]any)
		if !ok {
			return nil, NewStageError("transform", "wrong_type", "find_index first argument must be a JSON array")
		}
		matchIdx := -1
		for i, elem := range arr {
			childEnv := *env
			childEnv.Current = elem
			childEnv.HasCur = true
			sub := &exprParser{toks: predToks}
			res, err := sub.evalEq(&childEnv)
			env.Steps = childEnv.Steps
			if err != nil {
				if se, ok := err.(*StageError); ok && (se.Code == "field_missing" || se.Code == "wrong_type") {
					continue
				}
				return nil, err
			}
			if sub.peek().kind != tokEOF {
				return nil, NewStageError("input", "invalid_policy", "invalid trailing tokens in find_index predicate")
			}
			matched, ok := res.(bool)
			if !ok {
				return nil, NewStageError("input", "invalid_policy", "find_index predicate must evaluate to bool")
			}
			if matched {
				if matchIdx != -1 {
					return nil, NewStageError("transform", "match_count", "find_index matched multiple elements")
				}
				matchIdx = i
			}
		}
		if matchIdx == -1 {
			return nil, NewStageError("transform", "match_count", "find_index matched 0 elements")
		}
		return big.NewInt(int64(matchIdx)), nil

	case "dec":
		val, err := p.evalEq(env)
		if err != nil {
			return nil, err
		}
		if p.next().kind != tokComma {
			return nil, NewStageError("input", "invalid_policy", "dec expects (value, scale)")
		}
		scaleVal, err := p.evalEq(env)
		if err != nil {
			return nil, err
		}
		if p.next().kind != tokRParen {
			return nil, NewStageError("input", "invalid_policy", "missing ')' after dec()")
		}
		sb, err := toBigInt(scaleVal)
		if err != nil || !sb.IsInt64() {
			return nil, NewStageError("input", "invalid_policy", "dec scale must be integer")
		}
		return ParseExactDecimal(val, int(sb.Int64()))

	case "div_half_even":
		numVal, err := p.evalEq(env)
		if err != nil {
			return nil, err
		}
		if p.next().kind != tokComma {
			return nil, NewStageError("input", "invalid_policy", "div_half_even expects (num, den)")
		}
		denVal, err := p.evalEq(env)
		if err != nil {
			return nil, err
		}
		if p.next().kind != tokRParen {
			return nil, NewStageError("input", "invalid_policy", "missing ')' after div_half_even()")
		}
		num, err := toBigInt(numVal)
		if err != nil {
			return nil, err
		}
		den, err := toBigInt(denVal)
		if err != nil {
			return nil, err
		}
		return DivHalfEven(num, den)

	default:
		return nil, NewStageError("input", "invalid_policy", fmt.Sprintf("unsupported function %q", fn))
	}
}
