import type { Metadata } from 'next';
import { SetupPageView } from '@/components/auth-pages';

export const metadata: Metadata = {
  title: '首次初始化',
};

export default function SetupPage() {
  return <SetupPageView />;
}
