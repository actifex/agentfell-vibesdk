import { useMemo } from 'react';

export function useIsEmbedded(): boolean {
	return useMemo(() => {
		try {
			return window.self !== window.top;
		} catch {
			return true;
		}
	}, []);
}
