import type { Metadata } from 'next';
import { LoginPageView } from '@/components/auth-pages';

export const metadata: Metadata = {
  title: '登录',
};

export default function LoginPage() {
  return <LoginPageView />;
}
