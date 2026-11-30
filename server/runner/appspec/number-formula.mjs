import { z } from 'zod';

export const formulaCapability = 'formula-number';
const binary = Object.freeze({ add: '(left, right) => left + right', subtract: '(left, right) => left - right',
  multiply: '(left, right) => left * right', divide: '(left, right) => left / right', min: 'Math.min', max: 'Math.max' });
const unary = Object.freeze({ absolute: 'Math.abs', sqrt: 'Math.sqrt' });

export const formulaExpression = z.array(z.union([z.number(), z.enum(['input', ...Object.keys(binary), ...Object.keys(unary)])])).min(1).max(24);

export function validFormula(expression) {
  let depth = 0;
  for (const token of expression) {
    if (typeof token === 'number' || token === 'input') depth += 1;
    else if (depth < (Object.hasOwn(binary, token) ? 2 : 1)) return false;
    else if (Object.hasOwn(binary, token)) depth -= 1;
  }
  return depth === 1 && expression.includes('input');
}

export function renderNumberFormulas(formulas) {
  const expressions = Object.fromEntries(formulas.map(({ id, expression }) => [id, expression]));
  const operations = (items) => Object.entries(items).map(([name, source]) => `${name}: ${source}`).join(',\n  ');
  return `const expressions = ${JSON.stringify(expressions, null, 2)};
const unary = {
  ${operations(unary)},
};
const binary = {
  ${operations(binary)},
};

export function evaluateFormula(id, input) {
  const values = [];
  for (const item of expressions[id]) {
    if (item === 'input') values.push(input);
    else if (typeof item === 'number') values.push(item);
    else if (Object.hasOwn(unary, item)) values.push(unary[item](values.pop()));
    else {
      const right = values.pop();
      values.push(binary[item](values.pop(), right));
    }
  }
  return values[0];
}
`;
}
