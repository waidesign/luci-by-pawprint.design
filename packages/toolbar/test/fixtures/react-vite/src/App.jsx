import { useEffect, useRef, useState } from 'react';
import './App.css';
import { BadgeFlex } from './components/BadgeFlex';
import { Card } from './components/Card';
import { ClassSwitchBox } from './components/ClassSwitchBox';
import { ClickPanel } from './components/ClickPanel';
import { ContainerCard } from './components/ContainerCard';
import { CurrentColorBox } from './components/CurrentColorBox';
import { Layout } from './components/Layout';
import { Leaker } from './components/Leaker';
import { ListSection } from './components/ListSection';
import { NormalFlow } from './components/NormalFlow';
import { ParentChild } from './components/ParentChild';
import { SameTextGroup } from './components/SameTextGroup';

function CarouselDemo() {
  const [idx, setIdx] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setIdx((n) => (n + 1) % 3), 350);
    return () => window.clearInterval(t);
  }, []);
  return (
    <div id="carousel-demo" className="carousel-viewport">
      <div id="carousel-track" className="carousel-track" style={{ transform: `translateX(-${idx * 100}%)` }}>
        <div className="carousel-slide">Slide 1</div>
        <div className="carousel-slide">Slide 2</div>
        <div className="carousel-slide">Slide 3</div>
      </div>
    </div>
  );
}

function SkeletonDemo() {
  const [ready, setReady] = useState(false);
  return (
    <div style={{ minHeight: '64px' }}>
      <div id="skeleton-loaded">Loaded hours</div>
      {!ready ? <div id="skeleton-box" className="skeleton-box" aria-hidden="true" /> : null}
      <button id="resolve-loader-btn" type="button" onClick={() => window.setTimeout(() => setReady(true), 700)}>
        Resolve loader
      </button>
    </div>
  );
}

function SkeletonAutoDemo() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setReady(true), 1200);
    return () => window.clearTimeout(t);
  }, []);
  return (
    <section id="skeleton-auto-section" style={{ minHeight: '64px' }}>
      {ready
        ? <div id="skeleton-auto-content">Fresh studio schedule</div>
        : <div id="skeleton-auto-placeholder" className="skeleton-box" aria-hidden="true" />}
    </section>
  );
}

function MotionDemo() {
  const ref = useRef(null);
  useEffect(() => {
    let id = 0;
    const t0 = performance.now();
    const step = (now) => {
      if (ref.current) {
        const x = Math.round(Math.sin((now - t0) / 180) * 12 + 12);
        ref.current.style.transform = `translateX(${x}px)`;
      }
      id = window.requestAnimationFrame(step);
    };
    id = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(id);
  }, []);
  return <div id="motion-block" ref={ref}>Moving</div>;
}

function TimerDemo() {
  const [ticks, setTicks] = useState(0);
  useEffect(() => {
    const t = window.setInterval(() => setTicks((n) => n + 1), 300);
    return () => window.clearInterval(t);
  }, []);
  return <output id="timer-output">{ticks}</output>;
}

function TransitionDemo() {
  const [active, setActive] = useState(false);
  return (
    <div>
      <button id="trans-btn" type="button" onClick={() => setActive((v) => !v)}>Toggle</button>
      <div
        id="trans-box"
        className="transition-box"
        style={{ backgroundColor: active ? '#dbeafe' : '#ffffff' }}
      >
        Box
      </div>
    </div>
  );
}

function HashDemo() {
  const [hash, setHash] = useState(() => window.location.hash || '#/a');
  useEffect(() => {
    const onHash = () => setHash(window.location.hash || '#/a');
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  return (
    <div id="hash-router-demo">
      <a id="hash-link-a" href="#/a">Page A</a>
      <a id="hash-link-b" href="#/b">Page B</a>
      <a id="hash-anchor" href="#section-1">Anchor</a>
      <p id="hash-view">{hash === '#/b' ? 'Route B' : 'Route A'}</p>
    </div>
  );
}

export default function App() {
  const [extraCards, setExtraCards] = useState(0);
  const search = window.location.search;
  const params = new URLSearchParams(search);

  if (params.has('cap')) {
    const count = Number(params.get('cap')) || 5050;
    return (
      <main className="fixture-main" id="fixture-root">
        <h1 id="cap-title">Cap Directory</h1>
        {Array.from({ length: count }, (_, i) => (
          <div key={i} id={i === 0 ? 'cap-first' : undefined} className="cap-item">
            Item {i}
          </div>
        ))}
      </main>
    );
  }

  return (
    <main className="fixture-main" id="fixture-root">
      <NormalFlow />
      <section id="card-section-1">
        <Card id="card-1" title="Clay Bench" />
      </section>
      <section id="card-section-2">
        <Card id="card-2" title="Print Bench" defaultOpen />
        {Array.from({ length: extraCards }, (_, i) => (
          <Card key={`extra-${i}`} id={`card-extra-${i}`} title={`Extra Bench ${i + 1}`} />
        ))}
        <button id="load-more-btn" type="button" onClick={() => setExtraCards((n) => n + 1)}>
          Load more
        </button>
      </section>
      <Layout />
      <Leaker />
      <ParentChild />
      <ListSection />
      <SameTextGroup />
      <ClickPanel />
      <ClassSwitchBox />
      <BadgeFlex />
      <CurrentColorBox>
        <div id="current-color-child" className="current-color-child">
          Border
        </div>
      </CurrentColorBox>
      <ContainerCard />
      {params.has('carousel') ? <CarouselDemo /> : null}
      {params.has('skeleton') ? <SkeletonDemo /> : null}
      {params.has('skeleton-auto') ? <SkeletonAutoDemo /> : null}
      {params.has('motion') ? <MotionDemo /> : null}
      {params.has('timer') ? <TimerDemo /> : null}
      {params.has('anim') ? <div id="css-anim-box" className="css-anim-box" /> : null}
      {params.has('transition') ? <TransitionDemo /> : null}
      {params.has('hover') ? <button id="hover-btn" type="button" className="hover-btn">Hover me</button> : null}
      {params.has('hash') ? <HashDemo /> : null}
      {params.has('lazyimg') ? (
        <div>
          <style>{`@font-face { font-family: 'LateLocalFont'; src: url('/late-font.woff2') format('woff2'); font-display: swap; } .late-font-sample { font-family: 'LateLocalFont', system-ui, sans-serif; font-size: 16px; display: inline-block; }`}</style>
          <p id="late-font-text" className="late-font-sample">Workshop hours</p>
          <div style={{ marginTop: '1400px' }}>
            <img id="lazy-img" loading="lazy" src="/studio.svg" width="120" height="60" alt="Studio" />
          </div>
        </div>
      ) : null}
    </main>
  );
}
