var e=[`Course Overview`,`Lecture Overview`,`Overview`,`Key Highlights`,`Highlights`,`Who Should Attend\\?`,`Who Should Attend`,`What You Will Learn`,`What You'll Learn`,`Course Features`,`Key Features`,`Topics Covered`,`Syllabus Covered`,`Syllabus`,`Learning Outcomes`,`Prerequisites`,`Exam Focus`,`Course Structure`,`Important Note`,`Note`],t=RegExp(`(?<=\\S)\\s+(?=(?:${e.join(`|`)})(?:\\s*[:\\-–]|\\s|$))`,`gi`),n=/\b(?:Course|Lecture|Key|Important)$/i,r=RegExp(`^(?:\\*\\*|#+\\s*)?(${e.join(`|`)})(?:\\*\\*)?\\s*[:\\-–]?\\s*(.*)$`,`i`);function i(e){if(!e||typeof e!=`string`)return``;let i=e.replace(/\r\n/g,`
`).replace(/[ \t]+/g,` `).replace(/\n{3,}/g,`

`).trim();if(!i)return``;i=i.replace(t,(e,t,r)=>{let i=r.slice(Math.max(0,t-20),t).trimEnd();return n.test(i)?e:`

`}),i=i.replace(/\s+[•●▪▸]\s+/g,`
- `);let a=i.split(`
`).map(e=>e.trim()).filter(Boolean),o=[];for(let e of a){let t=e.match(r);if(t){let e=t[1].replace(/\s+/g,` `).trim(),n=(t[2]||``).trim();o.length>0&&o[o.length-1]!==``&&o.push(``),o.push(e),n&&o.push(n)}else/^[-*]\s+/.test(e)?o.push(`- ${e.replace(/^[-*]\s+/,``).trim()}`):o.push(e)}return o.join(`
`).replace(/\n{3,}/g,`

`).trim()}function a(t){if(!t||typeof t!=`string`)return[];let n=i(t);if(!n)return[];let r=n.split(`
`).map(e=>e.trim()),a=[];return r.forEach((t,n)=>{if(!t)return;let r=t.replace(/^#+\s*/,``).trim();if(/^[-*]\s+/.test(t)){a.push({type:`bullet`,text:t.replace(/^[-*]\s+/,``).trim()});return}if(e.some(e=>RegExp(`^(?:\\*\\*)?${e}(?:\\*\\*)?:?$`,`i`).test(r))){a.push({type:`heading`,text:r.replace(/^\*\*|\*\*$/g,``).replace(/:$/,``)});return}if(n===0&&r.includes(`|`)&&r.length<180){a.push({type:`title`,text:r});return}let i=a[a.length-1];if(i&&i.type===`heading`&&/^(key highlights|highlights|what you will learn|what you'll learn|course features|key features|topics covered|learning outcomes|who should attend)/i.test(i.text)&&r.length>80&&/[.!?]\s+/.test(r)){let e=r.split(/(?<=[.!?])\s+/).map(e=>e.trim()).filter(Boolean);if(e.length>1){e.forEach(e=>a.push({type:`bullet`,text:e}));return}}a.push({type:`paragraph`,text:r})}),a}export{a as n,i as t};