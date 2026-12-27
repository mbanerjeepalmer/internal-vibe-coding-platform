import type { RequestHandler } from './$types';
import contract from '../../../docs/worker-contract.md?raw';

/** Serve the canonical contract without maintaining a second public copy. */
export const GET: RequestHandler = () =>
	new Response(contract, {
		headers: {
			'content-type': 'text/markdown; charset=utf-8',
			'cache-control': 'public, max-age=0, must-revalidate',
			'x-content-type-options': 'nosniff'
		}
	});
