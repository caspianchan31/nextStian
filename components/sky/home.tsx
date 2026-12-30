import Image from 'next/image';
import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { DEFAULT_SPACE_SLUG } from '@/lib/docs/paths';
import preview from './home-preview.jpg';
import '@/app/theme-sky-home.css';

const DOCS_HREF = `/docs/${DEFAULT_SPACE_SLUG}`;

export function SkyHome({ signedIn }: { signedIn: boolean }) {
  return (
    <div className="sky-home">
      <header className="sky-home-header">
        <span className="sky-home-brand">
          <span className="sky-home-mark" aria-hidden />
          NextStian
        </span>
        <nav className="sky-home-nav" aria-label="首页导航">
          <Link href={DOCS_HREF} className="sky-home-btn">
            查看文档
          </Link>
          <Link href={signedIn ? DOCS_HREF : '/login'} className="sky-home-btn sky-home-btn-dark">
            {signedIn ? '进入文档' : '登录'}
          </Link>
        </nav>
      </header>

      <main>
        <section className="sky-home-hero" aria-labelledby="sky-home-title">
          <p className="sky-home-pill">
            <span className="sky-home-dot" aria-hidden />
            Claude Code、Cursor、Codex 可以直接读写
          </p>
          <h1 id="sky-home-title" className="sky-home-title">
            <span>人和 AI，</span>
            <span>一起写好文档</span>
          </h1>
          <p className="sky-home-lead">AI 的改动，可以先审后发。</p>
          <div className="sky-home-actions">
            <Link href={DOCS_HREF} className="sky-home-btn sky-home-btn-lg sky-home-btn-dark">
              开始阅读
              <ArrowRight size={16} strokeWidth={1.7} aria-hidden />
            </Link>
            <Link href="/keys" className="sky-home-btn sky-home-btn-lg sky-home-btn-ghost">
              接入你的 AI
            </Link>
          </div>
        </section>

        <figure className="sky-home-preview">
          <Image
            src={preview}
            unoptimized
            alt="NextStian 文档阅读页的实机截图"
            loading="eager"
          />
        </figure>
      </main>
    </div>
  );
}
