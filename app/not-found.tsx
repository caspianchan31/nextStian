import type { Metadata } from 'next';
import { NotFoundView } from '@/components/not-found-view';

export const metadata: Metadata = { title: '找不到页面' };

export default function NotFound() {
  return (
    <main className="flex min-h-screen flex-col">
      <NotFoundView />
    </main>
  );
}
