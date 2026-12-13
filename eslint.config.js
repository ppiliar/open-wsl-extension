const tseslintPlugin = require('@typescript-eslint/eslint-plugin');
const tsParser = require('@typescript-eslint/parser');

const commonRules = {
	curly: 'warn',
	eqeqeq: 'warn',
	'no-throw-literal': 'warn',
	'no-debugger': 'warn',
	'no-duplicate-imports': 'warn',
	'no-async-promise-executor': 'warn',
	'no-var': 'warn',
};

module.exports = [
	{
		ignores: ['node_modules/**', 'out/**', 'dist/**', '**/*.d.ts', '*.js'],
	},
	{
		files: ['src/**/*.ts'],
		languageOptions: {
			parser: tsParser,
			parserOptions: {
				ecmaVersion: 2022,
				sourceType: 'module',
			},
		},
		plugins: {
			'@typescript-eslint': tseslintPlugin,
		},
		rules: {
			...commonRules,
			'@typescript-eslint/naming-convention': [
				'warn',
				{
					selector: 'class',
					format: ['PascalCase'],
				},
			],
		},
	},
	{
		files: ['scripts/**/*.js'],
		languageOptions: {
			ecmaVersion: 2022,
			sourceType: 'commonjs',
		},
		rules: commonRules,
	},
];
