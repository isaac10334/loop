/** Host-only split policy; reflow follows pane width, not the outer window. */
export const style = `
.wb-notes{container-type:inline-size;color:#172e32;background:#f7f8f4;font:1rem/1.5 system-ui;border-radius:.75rem}
.wb-notes *{box-sizing:border-box}
.wb-notes .notes-split{display:grid;grid-template-columns:minmax(11rem,28%) minmax(0,1fr);gap:1.5rem;padding:1.25rem}
.wb-notes .notes-split>div{min-width:0}
.wb-notes h3{font:600 1.35rem/1.25 system-ui;margin:0 0 1rem;overflow-wrap:anywhere}
.wb-notes [role=listbox]{list-style:none;display:grid;gap:.25rem;margin:0 0 .75rem;padding:.25rem;max-height:22rem;overflow:auto}
.wb-notes [role=option]{display:block;cursor:pointer;padding:.65rem;border-radius:.4rem;overflow-wrap:anywhere}
.wb-notes [aria-selected=true]{background:#14574e;color:white}
.wb-notes [data-layout=row],.wb-notes textarea+div{display:flex;flex-wrap:wrap;gap:.5rem}
.wb-notes textarea+div{justify-content:space-between;font-size:.9rem}
.wb-notes small{display:block;margin-top:.6rem;color:#43575e}
.wb-notes button{color:inherit;border:1px solid #8ea4a0;background:white;border-radius:.4rem;padding:.45rem .8rem;min-height:44px;font:inherit;cursor:pointer}
.wb-notes button:disabled{background:#edf0ef;color:#596769;border-color:#c7d0ce;cursor:default}
.wb-notes button:not(:disabled):hover,.wb-notes [role=option]:not([aria-selected=true]):hover{background:#dceee9}
.wb-notes textarea{display:block;width:100%;min-height:10rem;height:clamp(13rem,39vh,32rem);resize:vertical;overflow:auto;margin:1rem 0;padding:1rem;border:1px solid #8ea4a0;border-radius:.45rem;color:inherit;background:white;font:1.125rem/1.65 Georgia,serif}
.wb-notes :focus-visible{outline:3px solid #a13c00;outline-offset:2px}
@container (width < 36rem){.wb-notes .notes-split{grid-template-columns:minmax(0,1fr);padding:.75rem;gap:.75rem}.wb-notes [role=listbox]{max-height:8rem}}
`;
