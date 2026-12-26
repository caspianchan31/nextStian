import { redirect } from 'next/navigation';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';

export default function Page() {
  redirect(`/docs/${DEFAULT_SPACE_SLUG}`);
}
