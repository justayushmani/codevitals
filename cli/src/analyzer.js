import fs from 'fs/promises';
import path from 'path';
import fg from 'fast-glob';
import { parse } from '@babel/parser';
import traverseModule from '@babel/traverse';
const traverse = traverseModule.default || traverseModule;

// Basic regex for potential secrets
const SECRET_REGEX = /(?:api_key|secret|password|token|aws_access_key_id)["']?\s*[:=]\s*["']([^"']{10,})["']/i;
const SENSITIVE_ROUTES_REGEX = /\/(?:admin|api\/protected)/;
const AUTH_MIDDLEWARE_REGEX = /(?:verifyJWT|requireAuth|passport|authMiddleware|isAuthenticated)/;

const EXPENSIVE_MODEL_PREFIXES = [
  'gpt-4',
  'gpt-4o',
  'o1',
  'o3',
  'claude-3-opus',
  'claude-opus-4',
  'claude-sonnet-4',
  'claude-3-5-sonnet',
  'claude-3-7-sonnet',
  'gemini-1.5-pro',
  'gemini-2.5-pro',
  'llama-3.3-70b-versatile'
];
const CHEAPER_MODEL_HINTS = ['mini', 'nano', 'haiku', 'flash', 'instant'];
const AI_ENDPOINT_PATTERN = /(?:api\.openai\.com|api\.anthropic\.com|api\.groq\.com|generativelanguage\.googleapis\.com|\/chat\/completions)/i;
const TOKEN_LIMIT_KEYS = new Set([
  'max_tokens',
  'max_completion_tokens',
  'max_output_tokens',
  'maxOutputTokens',
  'generationConfig'
]);
const LOOP_STATEMENT_TYPES = new Set([
  'ForStatement',
  'WhileStatement',
  'DoWhileStatement',
  'ForOfStatement',
  'ForInStatement'
]);
const ARRAY_ITERATOR_METHODS = new Set(['map', 'forEach', 'flatMap']);

function isExpensiveModelName(value) {
  if (typeof value !== 'string') return false;
  const lower = value.toLowerCase();
  if (CHEAPER_MODEL_HINTS.some(hint => lower.includes(hint))) return false;
  return EXPENSIVE_MODEL_PREFIXES.some(prefix => lower === prefix || lower.startsWith(`${prefix}-`) || lower.startsWith(`${prefix}@`));
}

function getMemberChain(node) {
  const parts = [];
  let cur = node;
  while (cur && cur.type === 'MemberExpression') {
    if (cur.property?.type === 'Identifier') {
      parts.unshift(cur.property.name);
    }
    cur = cur.object;
  }
  if (cur?.type === 'Identifier') {
    parts.unshift(cur.name);
  }
  return parts.join('.');
}

function getStringLiteralValue(node) {
  if (!node) return null;
  if (node.type === 'StringLiteral') return node.value;
  if (node.type === 'TemplateLiteral' && node.quasis.length > 0) {
    return node.quasis.map(q => q.value.raw).join('');
  }
  return null;
}

function isAICallExpression(node) {
  if (!node || node.type !== 'CallExpression') return false;
  const callee = node.callee;

  if (callee.type === 'Identifier') {
    return ['generateText', 'streamText', 'generateObject'].includes(callee.name);
  }

  if (callee.type === 'MemberExpression') {
    const chain = getMemberChain(callee);
    if (
      chain.endsWith('.chat.completions.create') ||
      chain.endsWith('.messages.create') ||
      chain.endsWith('.responses.create') ||
      chain.endsWith('.generateContent') ||
      chain.endsWith('.generateContentStream')
    ) {
      return true;
    }
  }

  if (callee.type === 'Identifier' && callee.name === 'fetch') {
    const urlStr = getStringLiteralValue(node.arguments?.[0]);
    return Boolean(urlStr && AI_ENDPOINT_PATTERN.test(urlStr));
  }

  return false;
}

function extractAIOptionsObject(callNode) {
  const args = callNode.arguments || [];
  if (callNode.callee.type === 'Identifier' && callNode.callee.name === 'fetch') {
    const fetchOpts = args[1];
    if (fetchOpts?.type !== 'ObjectExpression') return null;
    const bodyProp = fetchOpts.properties.find(
      p => p.type === 'ObjectProperty' && p.key?.name === 'body'
    );
    if (
      bodyProp?.value?.type === 'CallExpression' &&
      getMemberChain(bodyProp.value.callee) === 'JSON.stringify' &&
      bodyProp.value.arguments?.[0]?.type === 'ObjectExpression'
    ) {
      return bodyProp.value.arguments[0];
    }
    return null;
  }
  return args.find(arg => arg.type === 'ObjectExpression') || null;
}

function isInsideLoop(nodePath) {
  let cur = nodePath.parentPath;
  while (cur) {
    if (LOOP_STATEMENT_TYPES.has(cur.node.type)) {
      return true;
    }
    if (
      (cur.node.type === 'ArrowFunctionExpression' || cur.node.type === 'FunctionExpression') &&
      cur.parentPath?.node.type === 'CallExpression' &&
      cur.parentPath.node.callee.type === 'MemberExpression' &&
      ARRAY_ITERATOR_METHODS.has(cur.parentPath.node.callee.property?.name)
    ) {
      return true;
    }
    if (cur.node.type === 'FunctionDeclaration') {
      return false;
    }
    cur = cur.parentPath;
  }
  return false;
}

function containsCall(node, { exactChain, methodNames } = {}) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'CallExpression') {
    if (exactChain && getMemberChain(node.callee) === exactChain) {
      return true;
    }
    if (
      methodNames &&
      node.callee?.type === 'MemberExpression' &&
      methodNames.has(node.callee.property?.name)
    ) {
      return true;
    }
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) {
      if (val.some(item => containsCall(item, { exactChain, methodNames }))) return true;
    } else if (val && typeof val.type === 'string') {
      if (containsCall(val, { exactChain, methodNames })) return true;
    }
  }
  return false;
}

function getLineSnippet(lines, loc, maxLines = 25) {
  if (!loc) return '';
  const start = Math.max(0, loc.start.line - 1);
  const end = Math.min(lines.length, Math.min(loc.end.line, start + maxLines));
  return lines.slice(start, end).join('\n');
}

export async function analyzeProject(cwd) {
  const issues = [];
  const metrics = {
    baseScore: 100,
    exposedSecrets: 0,
    missingAuth: 0,
    deadCode: 0,
    consoleLogs: 0,
    tokenOptimizations: 0
  };

  const files = await fg('**/*.{js,jsx}', {
    cwd,
    ignore: ['**/node_modules/**', '**/.git/**', '**/dist/**', '**/build/**'],
    absolute: true
  });

  for (const file of files) {
    const code = await fs.readFile(file, 'utf-8');
    const relativePath = path.relative(cwd, file);

    // 1. Secret & API Key Leakage
    const lines = code.split('\n');
    lines.forEach((line, index) => {
      if (SECRET_REGEX.test(line)) {
        metrics.exposedSecrets++;
        issues.push({
          type: 'SecretLeak',
          file: relativePath,
          line: index + 1,
          snippet: line.trim(),
          originalCode: line.trim()
        });
      }
      
      // Console.log tracker
      if (line.includes('console.log(')) {
        metrics.consoleLogs++;
      }
    });

    // 2. Missing Authentication Checker
    // A rudimentary check if a sensitive route is defined but no auth middleware is present in the file
    if (SENSITIVE_ROUTES_REGEX.test(code) && !AUTH_MIDDLEWARE_REGEX.test(code)) {
      metrics.missingAuth++;
      issues.push({
        type: 'MissingAuth',
        file: relativePath,
        line: 1, // File level issue
        snippet: code.substring(0, 200) + '...', // First 200 chars for context
        originalCode: code
      });
    }

    // 3. Dead Code / Unused Functions
    try {
      const ast = parse(code, {
        sourceType: 'module',
        plugins: ['jsx']
      });

      // Keep track of function declarations and their references
      const declaredFunctions = new Map();
      const references = new Set();
      const exports = new Set();

      const addTokenAdvisory = (type, loc) => {
        if (!loc) return;
        metrics.tokenOptimizations++;
        const snippet = getLineSnippet(lines, loc);
        issues.push({
          type,
          category: 'TokenCost',
          severity: 'advisory',
          file: relativePath,
          line: loc.start.line,
          snippet,
          originalCode: snippet
        });
      };

      traverse(ast, {
        FunctionDeclaration(path) {
          if (path.node.id) {
            declaredFunctions.set(path.node.id.name, path);
          }
        },
        VariableDeclarator(path) {
          // Arrow functions assigned to variables
          if (
            path.node.id.type === 'Identifier' &&
            (path.node.init?.type === 'ArrowFunctionExpression' || path.node.init?.type === 'FunctionExpression')
          ) {
            declaredFunctions.set(path.node.id.name, path);
          }
        },
        Identifier(path) {
          if (
            path.parent.type !== 'FunctionDeclaration' && 
            path.parent.type !== 'VariableDeclarator' &&
            path.parent.type !== 'ExportSpecifier'
          ) {
            references.add(path.node.name);
          }
        },
        ExportNamedDeclaration(path) {
          if (path.node.declaration) {
            if (path.node.declaration.type === 'FunctionDeclaration' && path.node.declaration.id) {
              exports.add(path.node.declaration.id.name);
            } else if (path.node.declaration.type === 'VariableDeclaration') {
              path.node.declaration.declarations.forEach(d => {
                if (d.id.type === 'Identifier') exports.add(d.id.name);
              });
            }
          }
        },
        ExportDefaultDeclaration(path) {
           if (path.node.declaration.type === 'FunctionDeclaration' && path.node.declaration.id) {
             exports.add(path.node.declaration.id.name);
           }
        },
        // 4. AI Token Cost Optimizations (Advisory only — no score deduction)
        ObjectProperty(nodePath) {
          const propName = nodePath.node.key?.name || nodePath.node.key?.value;
          if (propName === 'model') {
            const modelName = getStringLiteralValue(nodePath.node.value);
            if (isExpensiveModelName(modelName)) {
              const parentCall = nodePath.findParent(p => p.isCallExpression());
              const isInAICall = parentCall && (
                isAICallExpression(parentCall.node) ||
                getMemberChain(parentCall.node.callee).endsWith('.getGenerativeModel')
              );
              const isExplicitLLMName = /^(?:gpt-4|claude-|gemini-|llama-)/i.test(modelName);
              if (isInAICall || isExplicitLLMName) {
                addTokenAdvisory('ExpensiveModel', nodePath.parentPath?.node.loc || nodePath.node.loc);
              }
            }
          }
        },
        CallExpression(nodePath) {
          if (!isAICallExpression(nodePath.node)) return;

          if (isInsideLoop(nodePath)) {
            addTokenAdvisory('AILoopCall', nodePath.node.loc);
          }

          const optionsObj = extractAIOptionsObject(nodePath.node);
          if (optionsObj) {
            const hasSpread = optionsObj.properties.some(p => p.type === 'SpreadElement');
            const hasTokenLimit = optionsObj.properties.some(
              p => p.type === 'ObjectProperty' && TOKEN_LIMIT_KEYS.has(p.key?.name || p.key?.value)
            );
            if (!hasSpread && !hasTokenLimit) {
              addTokenAdvisory('UnboundedTokens', nodePath.node.loc);
            }

            // Check for un-truncated JSON.stringify() inside prompt/content/messages
            const promptProps = optionsObj.properties.filter(
              p => p.type === 'ObjectProperty' && ['messages', 'prompt', 'contents', 'input', 'system'].includes(p.key?.name || p.key?.value)
            );
            const truncatingMethods = new Set(['slice', 'substring']);
            const hasUnboundedStringify = promptProps.some(prop => {
              const usesStringify = containsCall(prop.value, { exactChain: 'JSON.stringify' });
              const usesTruncation = containsCall(prop.value, { methodNames: truncatingMethods });
              return usesStringify && !usesTruncation;
            });
            if (hasUnboundedStringify) {
              addTokenAdvisory('OversizedPrompt', nodePath.node.loc);
            }
          }
        }
      });

      for (const [name, pathObj] of declaredFunctions.entries()) {
        if (!references.has(name) && !exports.has(name)) {
          metrics.deadCode++;
          const loc = pathObj.node.loc;
          const snippet = code.split('\n').slice(loc.start.line - 1, loc.end.line).join('\n');
          issues.push({
            type: 'DeadCode',
            file: relativePath,
            line: loc.start.line,
            snippet,
            originalCode: snippet
          });
        }
      }
    } catch (e) {
      // Ignore parse errors (might be some experimental syntax)
    }
  }

  // Calculate Score
  let score = metrics.baseScore 
              - (metrics.exposedSecrets * 30) 
              - (metrics.missingAuth * 25) 
              - (metrics.deadCode * 15) 
              - (metrics.consoleLogs > 0 ? 10 : 0);
  
  if (score < 0) score = 0;

  return { metrics: { ...metrics, finalScore: score }, issues };
}
