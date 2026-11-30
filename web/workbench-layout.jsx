import React from 'react';

export function WorkbenchMasthead({ status, children }) {
  return <header className="masthead">
    <div className="mark" aria-hidden="true">✦</div>
    <h1>AI 应用生成器</h1>
    <span className="local-status">{status}</span>
    {children}
  </header>;
}

export function ProjectTitle({ title, archived, headingRef, children }) {
  return <div className="project-header">
    <div className="project-identity">
      <h2 ref={headingRef} tabIndex={headingRef ? -1 : undefined}>{title}</h2>
      {archived && <p className="project-archive-status">已归档</p>}
    </div>
    {children}
  </div>;
}

export function PreviewHeading({ id, children }) {
  return <div className="preview-bar"><h3 id={id}>应用预览</h3>{children}</div>;
}
