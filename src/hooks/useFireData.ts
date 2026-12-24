import { useQuery } from '@tanstack/react-query';
import { fetchActiveFires } from '@/services/firmsApi';
import { fireEvents as mockFires } from '@/data/mockData';
import type { FireEvent } from '@/services/apiTypes';

const TWELVE_MINUTES = 12 * 60 * 1000;

export function useFireData() {
  return useQuery<FireEvent[], Error>({
    queryKey: ['fires'],
    queryFn: async () => {
      try {
        return await fetchActiveFires();
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn('[useFireData] Live fetch unavailable — falling back to demo data:', msg);
        return mockFires as FireEvent[];
      }
    },
    staleTime: TWELVE_MINUTES,
    refetchInterval: TWELVE_MINUTES,
    retry: 1,
    retryDelay: (attemptIndex) => Math.min(4000 * (attemptIndex + 1), 15000),
  });
}
