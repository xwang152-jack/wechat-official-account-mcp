/**
 * v3.1「AI 发稿闭环」自检脚本（无框架依赖，直接跑 dist 产物）
 *
 *   npm run build && node scripts/verify-publish-loop.mjs
 *
 * 覆盖：
 *  1. Markdown → 公众号 HTML：内联样式、转义、危险链接
 *  2. 正文图片自动转存：同一张图只传一次
 *  3. 草稿 add：Markdown + 正文图片 + 封面，一次调用到位
 *  4. markdownFile 的相对图片路径、外链拒绝、上传前先校验
 */
import assert from 'node:assert/strict';
import { basename } from 'node:path';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const { markdownToWechatHtml } = await import(path.join(root, 'dist/src/mcp-tool/markdown-article.js'));
const { draftMcpTool } = await import(path.join(root, 'dist/src/mcp-tool/tools/draft-tool.js'));
const { readLocalFile } = await import(path.join(root, 'dist/src/utils/validation.js'));

// 1x1 红色像素
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8Dwn4GIwDgAh/wCAAfQB7uUAAAAAElFTkSuQmCC',
  'base64',
);
const DATA_URI = `data:image/png;base64,${PNG.toString('base64')}`;
const BODY_URL = 'https://mmbiz.qpic.cn/mmbiz_png/body/1';
const COVER = { mediaId: 'COVER_ID', url: 'https://mmbiz.qpic.cn/mmbiz_png/cover' };

/**
 * 记录请求的微信桩：真实 WechatApiClient 的 post/addPermanentMaterial/readLocalMedia 签名，
 * 本地文件读取走真实的 readLocalFile（路径校验不变）。
 */
function fakeWechat(overrides = {}) {
  const calls = [];
  return {
    calls,
    post: async (url, data) => {
      calls.push({ path: url, data });
      if (url === '/cgi-bin/media/uploadimg') return { url: overrides.bodyUrl ?? BODY_URL };
      if (url === '/cgi-bin/draft/add') return { media_id: 'DRAFT_ID' };
      throw new Error(`unexpected request ${url}`);
    },
    addPermanentMaterial: async (params) => {
      calls.push({ path: `/cgi-bin/material/add_material?type=${params.type}`, data: params });
      return overrides.cover ?? COVER;
    },
    readLocalMedia: async (filePath, maxBytes) => {
      const { buffer, resolvedPath } = await readLocalFile(filePath, maxBytes);
      return { buffer, resolvedPath, fileName: basename(resolvedPath) };
    },
  };
}

const jsonOf = (result) => JSON.parse(result.content[0].text);

// ---------- 1. Markdown → 内联样式 HTML ----------
{
  const { html, images } = await markdownToWechatHtml(
    [
      '# 标题一', '',
      '第一段，含 **加粗**、`code` 与 [链接](https://example.com/?a=1&b=2)。', '',
      '## 小节', '', '- 项目一', '- 项目二', '', '> 引用 <b>原文</b>', '',
      '| 列A | 列B |', '| --- | :-: |', '| 1 | 2 |', '',
      '```js', 'a < b && c', '```', '',
      'a < b & c', '',
      '<script>alert(1)</script>', '',
      '[坏链接](javascript:alert(1))', '',
    ].join('\n'),
    async () => assert.fail('没有图片时不应触发上传'),
  );

  // 公众号正文只认内联样式：<style> 与 class 在客户端不生效；基础字号和颜色放在最外层继承
  assert.match(html, /^<section style="[^"]+"><h1 style="[^"]+">标题一<\/h1>/);
  assert.match(html, /<\/section>$/);
  assert.match(
    html,
    /<p style="[^"]+">第一段，含 <strong>加粗<\/strong>、<code style="[^"]+">code<\/code> 与 <a href="https:\/\/example\.com\/\?a=1&amp;b=2"[^>]*>链接<\/a>。<\/p>/,
  );
  assert.match(html, /<h2 style="[^"]+">小节<\/h2>/);
  assert.match(html, /<ul style="[^"]+">\s*<li style="[^"]+">项目一<\/li>\s*<li style="[^"]+">项目二<\/li>\s*<\/ul>/);
  assert.match(html, /<blockquote style="[^"]+">\s*<p style="[^"]+">引用 <b>原文<\/b><\/p>\s*<\/blockquote>/);
  assert.match(html, /<table style="[^"]+">[\s\S]*<th style="[^"]+">列A<\/th><th style="[^"]+" align="center">列B<\/th>[\s\S]*<td style="[^"]+">1<\/td>/);
  assert.match(html, /<pre style="[^"]+"><code>a &lt; b &amp;&amp; c<\/code><\/pre>/);
  assert.match(html, /<p style="[^"]+">a &lt; b &amp; c<\/p>/);
  assert.doesNotMatch(html, /<script/i, '原始 HTML 里的脚本不能进入正文');
  assert.doesNotMatch(html, /javascript:/i, 'javascript: 链接不能进入正文');
  assert.match(html, /坏链接/, '去掉危险链接后保留链接文字');
  assert.doesNotMatch(html, /\sclass="/);
  assert.doesNotMatch(html, /<style/);
  assert.deepEqual(images, []);
  console.log('✓ 1. Markdown → 内联样式 HTML（转义、脚本、危险链接）');
}

// ---------- 2. 正文图片自动转存 ----------
{
  const asked = [];
  const { html, images } = await markdownToWechatHtml(
    '![图一](chart.png)\n\n再次引用 ![图一](chart.png)\n\n![图二](<my pic.jpeg>)',
    async (ref) => {
      asked.push(ref);
      return `https://mmbiz.qpic.cn/${encodeURIComponent(ref)}`;
    },
  );
  assert.deepEqual(asked, ['chart.png', 'my pic.jpeg'], '同一张图只应上传一次');
  assert.equal((html.match(/<img /g) ?? []).length, 3, '每个图片语法都要输出 img 标签');
  assert.match(html, /<img src="https:\/\/mmbiz\.qpic\.cn\/chart\.png" alt="图一"/);
  assert.match(html, /<img src="https:\/\/mmbiz\.qpic\.cn\/my%20pic\.jpeg" alt="图二"/);
  assert.deepEqual(images, [
    { ref: 'chart.png', url: 'https://mmbiz.qpic.cn/chart.png' },
    { ref: 'my pic.jpeg', url: 'https://mmbiz.qpic.cn/my%20pic.jpeg' },
  ]);
  console.log('✓ 2. 正文图片自动转存，同一张图只上传一次');
}

// ---------- 3. 草稿 add：Markdown + 正文图片 + 封面一次到位 ----------
{
  const client = fakeWechat();
  const result = await draftMcpTool.handler({
    action: 'add',
    articles: [{
      title: 'MD 标题',
      digest: '摘要',
      markdown: `# 你好\n\n![示意](${DATA_URI})`,
      coverImage: { fileData: PNG.toString('base64'), fileName: 'cover.png' },
    }],
  }, client);

  assert.deepEqual(
    client.calls.map((c) => c.path),
    ['/cgi-bin/media/uploadimg', '/cgi-bin/material/add_material?type=image', '/cgi-bin/draft/add'],
    '顺序应为：正文图片 → 封面 → 建草稿',
  );
  assert.ok(client.calls[0].data.getBuffer().includes(PNG), '正文图片应以 multipart 上传原始字节');
  assert.equal(client.calls[1].data.type, 'image');
  assert.ok(client.calls[1].data.media.equals(PNG), '封面应以永久图片素材上传');

  const article = client.calls[2].data.articles[0];
  assert.equal(article.title, 'MD 标题');
  assert.equal(article.thumb_media_id, 'COVER_ID', '封面应使用自动上传得到的 mediaId');
  assert.match(article.content, /^<section style="[^"]+"><h1 style="[^"]+">你好<\/h1>/);
  assert.match(article.content, /<img src="https:\/\/mmbiz\.qpic\.cn\/mmbiz_png\/body\/1" alt="示意"/);

  assert.deepEqual(jsonOf(result), {
    action: 'add',
    mediaId: 'DRAFT_ID',
    articleCount: 1,
    images: [{ ref: 'data:image/png', url: BODY_URL }],
    covers: [COVER],
  });
  console.log('✓ 3. 草稿 add：Markdown + 正文图片 + 封面一次到位');
}

// ---------- 4. markdownFile、外链拒绝、上传前先校验 ----------
{
  const dir = await mkdtemp(path.join(tmpdir(), 'wechat-mcp-md-'));
  try {
    await mkdir(path.join(dir, 'img'));
    await writeFile(path.join(dir, 'img', 'a.png'), PNG);
    await writeFile(path.join(dir, 'post.md'), '# 标题\n\n![x](img/a.png)');

    const client = fakeWechat();
    const result = await draftMcpTool.handler({
      action: 'add',
      articles: [{ title: 'T', markdownFile: path.join(dir, 'post.md'), thumbMediaId: 'THUMB' }],
    }, client);
    assert.equal(client.calls[0].path, '/cgi-bin/media/uploadimg', '相对路径应按 Markdown 文件所在目录解析');
    assert.ok(client.calls[0].data.getBuffer().includes(PNG));
    assert.match(client.calls[1].data.articles[0].content, /<img src="https:\/\/mmbiz\.qpic\.cn\/mmbiz_png\/body\/1" alt="x"/);
    assert.deepEqual(jsonOf(result), {
      action: 'add', mediaId: 'DRAFT_ID', articleCount: 1,
      images: [{ ref: path.join('img', 'a.png'), url: BODY_URL }],
      covers: [],
    });

    // 微信会过滤外链图片：必须本地报错，而不是静默丢图
    const external = fakeWechat();
    await assert.rejects(
      () => draftMcpTool.handler({
        action: 'add',
        articles: [{ title: 'T', markdown: '![x](https://example.com/a.png)', thumbMediaId: 'THUMB' }],
      }, external),
      /外链|外部链接/,
      '外链图片应被拒绝',
    );
    assert.deepEqual(external.calls, [], '拒绝外链时不应发生任何上传');

    // 标题、摘要等静态字段要在上传之前校验，否则白白留下删不掉的正文图片
    const invalid = fakeWechat();
    await assert.rejects(
      () => draftMcpTool.handler({
        action: 'add',
        articles: [{ title: '字'.repeat(33), markdown: `![x](${DATA_URI})`, thumbMediaId: 'THUMB' }],
      }, invalid),
      /标题/,
      '超长标题应报错',
    );
    assert.deepEqual(invalid.calls, [], '静态字段不合法时不应上传任何图片');

    await assert.rejects(
      () => draftMcpTool.handler({
        action: 'add',
        articles: [{ title: 'T', content: '<p>a</p>', markdown: '# b', thumbMediaId: 'THUMB' }],
      }, fakeWechat()),
      /只能提供一个/,
      'content 与 markdown 不能同时提供',
    );

    // 正文图片走 uploadimg：微信限制 jpg/png、1MB 以内
    await assert.rejects(
      () => draftMcpTool.handler({
        action: 'add',
        articles: [{ title: 'T', markdown: `![x](data:image/png;base64,${Buffer.alloc(1024 * 1024 + 1).toString('base64')})`, thumbMediaId: 'THUMB' }],
      }, fakeWechat()),
      /1MB/,
      '超过 1MB 的正文图片应报错',
    );
    await assert.rejects(
      () => draftMcpTool.handler({
        action: 'add',
        articles: [{ title: 'T', markdown: `![x](data:image/gif;base64,${PNG.toString('base64')})`, thumbMediaId: 'THUMB' }],
      }, fakeWechat()),
      /jpg|png/i,
      '非 jpg/png 的正文图片应报错',
    );

    // 生成的 HTML 带内联样式后变长，仍受微信正文上限约束
    await assert.rejects(
      () => draftMcpTool.handler({
        action: 'add',
        articles: [{ title: 'T', markdown: Array.from({ length: 600 }, () => '段落').join('\n\n'), thumbMediaId: 'THUMB' }],
      }, fakeWechat()),
      /20000/,
      '超长正文应报错',
    );

    // Markdown 里的图片路径常按 URL 规则转义（空格写成 %20）
    await writeFile(path.join(dir, 'img', 'a b.png'), PNG);
    await writeFile(path.join(dir, 'post2.md'), '![x](img/a%20b.png)');
    const encoded = fakeWechat();
    await draftMcpTool.handler({
      action: 'add',
      articles: [{ title: 'T', markdownFile: path.join(dir, 'post2.md'), thumbMediaId: 'THUMB' }],
    }, encoded);
    assert.ok(encoded.calls[0].data.getBuffer().includes(PNG), '转义过的图片路径应能读到文件');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  console.log('✓ 4. markdownFile 相对图片 / 外链拒绝 / 上传前先校验 / 图片与正文上限');
}

// ---------- 5. 草稿 update：只传要改的字段，其余保持原样 ----------
{
  const stored = {
    news_item: [{
      article_type: 'news',
      title: '旧标题',
      author: '作者',
      digest: '摘要',
      content: '<p>旧正文</p>',
      content_source_url: 'https://example.com/src',
      thumb_media_id: 'THUMB',
      show_cover_pic: 1,
      need_open_comment: 1,
      only_fans_can_comment: 0,
      url: 'https://mp.weixin.qq.com/s/draft',
    }],
  };
  const client = fakeWechat();
  client.post = async (url, data) => {
    client.calls.push({ path: url, data });
    if (url === '/cgi-bin/draft/get') return stored;
    if (url === '/cgi-bin/draft/update') return { errcode: 0 };
    if (url === '/cgi-bin/media/uploadimg') return { url: BODY_URL };
    throw new Error(`unexpected request ${url}`);
  };
  const expectedArticle = {
    article_type: 'news',
    title: '新标题',
    author: '作者',
    digest: '摘要',
    content: '<p>旧正文</p>',
    content_source_url: 'https://example.com/src',
    thumb_media_id: 'THUMB',
    show_cover_pic: 0,
    need_open_comment: 1,
    only_fans_can_comment: 0,
  };

  const result = await draftMcpTool.handler({
    action: 'update', mediaId: 'M', index: 0, articles: [{ title: '新标题', showCoverPic: 0 }],
  }, client);
  assert.deepEqual(client.calls.map((c) => c.path), ['/cgi-bin/draft/get', '/cgi-bin/draft/update'], '更新前先取回当前文章');
  // 微信的 update 是整篇覆盖：没传的字段要原样带回去，url 这类非输入字段不能回传
  assert.deepEqual(client.calls[1].data, { media_id: 'M', index: 0, articles: expectedArticle });
  assert.deepEqual(jsonOf(result), { action: 'update', mediaId: 'M', index: 0, articleCount: 1, updatedFields: ['title', 'showCoverPic'] });

  // Markdown 改正文：只替换 content，标题、封面、评论开关都保持
  await draftMcpTool.handler({
    action: 'update', mediaId: 'M', index: 0, articles: [{ markdown: '# 新正文' }],
  }, client);
  const patched = client.calls[3].data.articles;
  assert.equal(patched.title, '旧标题');
  assert.equal(patched.thumb_media_id, 'THUMB');
  assert.match(patched.content, /^<section style="[^"]+"><h1 style="[^"]+">新正文<\/h1><\/section>$/);

  await assert.rejects(
    () => draftMcpTool.handler({ action: 'update', mediaId: 'M', index: 2, articles: [{ title: 'X' }] }, client),
    /索引为 2/,
    '草稿里没有这篇文章时应报错，而不是让微信返回晦涩的错误码',
  );
  assert.equal(client.calls.at(-1).path, '/cgi-bin/draft/get', '索引越界时不应发出 update');
  await assert.rejects(
    () => draftMcpTool.handler({ action: 'update', mediaId: 'M', index: 0, articles: [{}] }, client),
    /至少提供一个/,
    '空更新应报错',
  );
  console.log('✓ 5. 草稿 update 只改传入字段，其余保持原样');
}

// ---------- 6. 读回已发布文章 / 群发状态 ----------
{
  const { publishMcpTool } = await import(path.join(root, 'dist/src/mcp-tool/tools/publish-tool.js'));
  const { massSendMcpTool } = await import(path.join(root, 'dist/src/mcp-tool/tools/mass-send-tool.js'));

  const publishCalls = [];
  const published = await publishMcpTool.handler({ action: 'get_article', articleId: 'ART' }, {
    post: async (url, data) => {
      publishCalls.push({ url, data });
      return {
        news_item: [{
          title: 'T', author: 'A', digest: 'D', content: '<p>c</p>', content_source_url: 'https://example.com/src',
          thumb_media_id: 'TH', thumb_url: 'https://mmbiz.qpic.cn/thumb', url: 'https://mp.weixin.qq.com/s/1',
          need_open_comment: 1, only_fans_can_comment: 0, is_deleted: false,
        }],
      };
    },
  });
  assert.deepEqual(publishCalls, [{ url: '/cgi-bin/freepublish/getarticle', data: { article_id: 'ART' } }]);
  assert.deepEqual(jsonOf(published), {
    action: 'get_article', articleId: 'ART', articleCount: 1,
    articles: [{
      index: 0, title: 'T', author: 'A', digest: 'D', content: '<p>c</p>', contentSourceUrl: 'https://example.com/src',
      thumbMediaId: 'TH', thumbUrl: 'https://mmbiz.qpic.cn/thumb', url: 'https://mp.weixin.qq.com/s/1',
      needOpenComment: 1, onlyFansCanComment: 0, isDeleted: false,
    }],
  });
  await assert.rejects(
    () => publishMcpTool.handler({ action: 'get_article' }, { post: async () => ({}) }),
    /articleId/,
    '读回已发布文章必须带 articleId',
  );

  const massCalls = [];
  const status = await massSendMcpTool.handler({ action: 'get_mass_status', msgId: 198 }, {
    post: async (url, data) => { massCalls.push({ url, data }); return { msg_id: 198, msg_status: 'SENDING' }; },
  });
  assert.deepEqual(massCalls, [{ url: '/cgi-bin/message/mass/get', data: { msg_id: 198 } }]);
  assert.deepEqual(jsonOf(status), { action: 'get_mass_status', msgId: 198, status: 'SENDING', statusText: '发送中' });

  // 群发是异步的：发送结果里要告诉调用方怎么查
  const sent = jsonOf(await massSendMcpTool.handler({
    action: 'send_by_tag', msgtype: 'text', isToAll: true, content: 'hi',
  }, {
    sendMassMessageByTag: async () => ({ msgId: 7 }),
  }));
  assert.equal(sent.msgId, 7);
  assert.match(sent.note, /get_mass_status/);
  console.log('✓ 6. 读回已发布文章 / 查询群发状态');
}

// ---------- 7. 每个动作都写明自己的参数，且参数名真实存在 ----------
{
  const { z } = await import('zod');
  const { ACTION_CATALOG } = await import(path.join(root, 'dist/src/mcp-tool/registry.js'));
  const { mcpTools } = await import(path.join(root, 'dist/src/mcp-tool/tools/index.js'));
  const { domainTools } = await import(path.join(root, 'dist/src/mcp-tool/domains.js'));
  const { searchActionsTool } = await import(path.join(root, 'dist/src/mcp-tool/tools/meta-tools.js'));
  const byTool = new Map(mcpTools.map((tool) => [tool.name, tool]));
  const domainTool = (name) => domainTools.find((tool) => tool.name === name);
  const search = async (query, extra = {}) =>
    JSON.parse((await searchActionsTool.handler({ query, limit: 50, ...extra }, {})).content[0].text).actions;

  // 参数声明的格式：name* 必填、name? 可选、a|b 二选一，逗号分隔
  const namesOf = (hint) => (hint ? hint.split(/[,|]/).map((part) => part.trim().replace(/[*?]$/, '')) : []);
  const unknown = [];
  for (const spec of ACTION_CATALOG) {
    const known = Object.keys(byTool.get(spec.tool).inputSchema);
    for (const name of namesOf(spec.params)) {
      if (!known.includes(name)) unknown.push(`${spec.id} → ${name}`);
    }
  }
  assert.deepEqual(unknown, [], '参数声明里出现了 schema 中没有的参数');
  assert.equal(ACTION_CATALOG.find((s) => s.id === 'wechat_mass_send.send_by_tag').params,
    'msgtype*, isToAll|tagId, mediaId|content, sendIgnoreReprint?');
  assert.equal(ACTION_CATALOG.find((s) => s.id === 'wechat_draft.count').params, '', '无参数动作的声明应为空串');
  console.log('✓ 7. 每个动作都声明了自己的参数，且参数名真实存在');

  // ---------- 8. 域工具只带自己动作用得到的参数 ----------
  const keysOf = (tool) => Object.keys(tool.inputSchema).sort();
  assert.deepEqual(keysOf(domainTool('wechat_content_write')), ['action', 'articleId', 'articles', 'index', 'mediaId'],
    '写入工具不该带着列表才用的 offset / count');
  assert.deepEqual(keysOf(domainTool('wechat_messaging_read')), ['action', 'endTime', 'msgId', 'number', 'startTime'],
    '只读工具不该带着群发、模板消息的参数');
  assert.match(
    domainTool('wechat_content_write').inputSchema.action.description,
    /update: [^\n]*。参数：mediaId\*, index\*, articles\*\n/,
    'action 说明里要写清每个动作的参数',
  );
  console.log('✓ 8. 域工具只带自己动作用得到的参数，action 说明带参数列表');

  // ---------- 9. 正文图片上传成为一等动作 ----------
  const mediaWrite = domainTool('wechat_media_write');
  assert.ok(mediaWrite.inputSchema.action.options.includes('upload_img'), 'wechat_media_write 应直接提供 upload_img');
  const uploadClient = fakeWechat();
  const uploaded = jsonOf(await mediaWrite.handler({
    action: 'upload_img', fileData: PNG.toString('base64'), fileName: 'a.png',
  }, uploadClient));
  assert.equal(uploadClient.calls[0].path, '/cgi-bin/media/uploadimg');
  assert.equal(uploaded.url, BODY_URL);
  console.log('✓ 9. 正文图片上传是 wechat_media_write 的一等动作');

  // ---------- 10. search_actions 指向该用的工具，并能按需给出参数定义 ----------
  const draftAdd = (await search('草稿')).find((a) => a.id === 'wechat_draft.add');
  assert.deepEqual(draftAdd.call, { tool: 'wechat_content_write', action: 'add' }, '域内动作应指向域工具');
  assert.equal(draftAdd.params, 'articles*');
  const menuCreate = (await search('menu create'))[0];
  assert.equal(menuCreate.id, 'wechat_menu.create');
  assert.deepEqual(menuCreate.call, { tool: 'execute_write_action', action_id: 'wechat_menu.create' }, '长尾动作指向 execute_*');
  assert.equal(menuCreate.paramsSchema, undefined, '默认不返回参数定义，避免撑大结果');
  const detailed = (await search('menu create', { detail: true }))[0];
  assert.deepEqual(Object.keys(detailed.paramsSchema), ['menuData'], '参数定义里不该有 action');
  assert.match(detailed.paramsSchema.menuData.description, /button/, '长尾参数的说明要能被调用方看到');
  console.log('✓ 10. search_actions 指向正确的工具，detail 时给出参数定义');

  // ---------- 11. 域工具的参数定义对调用方可读 ----------
  const clientSchema = (tool) => z.toJSONSchema(z.object(tool.inputSchema), { io: 'input' });
  const messagingWrite = clientSchema(domainTool('wechat_messaging_write'));
  assert.equal(messagingWrite.properties.templateId.type, 'string', '同类型参数合并后不该是 anyOf[string,string]');
  assert.equal(messagingWrite.properties.content.type, 'string');
  assert.deepEqual(messagingWrite.properties.toUser.anyOf.map((option) => option.type), ['string', 'array'], '异型参数仍保留 union');
  const undescribed = [];
  for (const tool of domainTools) {
    for (const [name, property] of Object.entries(clientSchema(tool).properties)) {
      if (name !== 'action' && !property.description) undescribed.push(`${tool.name}.${name}`);
    }
  }
  assert.deepEqual(undescribed, [], '域工具的每个参数都要有说明');
  console.log('✓ 11. 域工具参数定义：同类型合并不再出现重复 anyOf，参数都有说明');
}

// ---------- 12. 单操作长尾动作可以通过 execute_*_action 执行 ----------
{
  const { executeReadActionTool } = await import(path.join(root, 'dist/src/mcp-tool/tools/meta-tools.js'));
  const card = jsonOf(await executeReadActionTool.handler({ action_id: 'wechat_product_card', params: { productId: 'p1' } }, {
    getProductCardInfo: async () => ({ productKey: 'KEY', DOM: '<section/>' }),
  }));
  assert.equal(card.productKey, 'KEY', '分发层不会带 action，单操作工具的 handler 不能强求它');
  console.log('✓ 12. 单操作长尾动作（商品卡片）可以通过 execute_read_action 执行');
}

// ---------- 13. 微信业务错误带上处理办法 ----------
{
  const { WechatApiClient } = await import(path.join(root, 'dist/src/wechat/api-client.js'));
  // 走真实的拦截器链：只替换最底层的 HTTP 适配器
  const clientReplying = (payload) => {
    const client = new WechatApiClient({ getConfigRevision: () => 0, getAccessToken: async () => ({ accessToken: 'T' }) });
    client.httpClient.defaults.adapter = async (config) => ({ data: payload, status: 200, statusText: 'OK', headers: {}, config });
    return client;
  };

  await assert.rejects(
    () => clientReplying({ errcode: 48001, errmsg: 'api unauthorized' }).get('/cgi-bin/user/get'),
    (error) => /api unauthorized.*\(48001\)/.test(error.message) && /未获得该接口权限/.test(error.message) && /check_capabilities/.test(error.message),
    '48001 应说明是账号权限问题并指向自检动作',
  );
  await assert.rejects(
    () => clientReplying({ errcode: 40164, errmsg: 'invalid ip' }).post('/cgi-bin/draft/add', {}),
    /白名单/, '40164 应提示加入 IP 白名单',
  );
  await assert.rejects(
    () => clientReplying({ errcode: 45009, errmsg: 'reach max api daily quota limit' }).get('/cgi-bin/user/get'),
    /调用次数/, '45009 应提示调用次数达上限',
  );
  // 没有收录的错误码原样透出，不编造解释
  await assert.rejects(
    () => clientReplying({ errcode: 47888, errmsg: 'something odd' }).get('/cgi-bin/user/get'),
    (error) => error.message === 'API Error: something odd (47888)',
    '未收录的错误码应保持原文',
  );
  console.log('✓ 13. 微信业务错误带上处理办法，未收录的错误码保持原文');
}

// ---------- 14. 权限自检 ----------
{
  const { accountMcpTool } = await import(path.join(root, 'dist/src/mcp-tool/tools/account-tool.js'));
  const denied = { errcode: 48001, errmsg: 'api unauthorized' };
  const replies = {
    '/cgi-bin/draft/count': { total_count: 3 },
    '/cgi-bin/freepublish/batchget': { item: [], total_count: 0, item_count: 0 },
    '/cgi-bin/material/get_materialcount': { image_count: 1 },
    '/cgi-bin/user/get': { ...denied, data: { openid: ['oFOLLOWER_SECRET'] } },
    '/cgi-bin/tags/get': denied,
    '/cgi-bin/tags/members/getblacklist': denied,
    '/cgi-bin/menu/get': { errcode: 46003, errmsg: 'menu no exist' },
    '/cgi-bin/template/get_all_private_template': denied,
    '/cgi-bin/customservice/getkflist': denied,
    '/cgi-bin/message/mass/speed/get': { speed: 0, realspeed: 0 },
    '/datacube/getusersummary': denied,
  };
  const probed = [];
  const report = jsonOf(await accountMcpTool.handler({ action: 'check_capabilities' }, {
    probe: async (method, path, data) => {
      probed.push({ method, path, data });
      // 与 WechatApiClient.probe 的返回一致：成功时微信不带 errcode
      const reply = replies[path] ?? { errcode: 99999, errmsg: 'unexpected probe' };
      return { errcode: reply.errcode ?? 0, errmsg: reply.errmsg ?? null };
    },
  }));

  assert.deepEqual(
    report.capabilities.map((capability) => `${capability.label}:${capability.status}`),
    [
      '草稿:ok', '发布:ok', '永久素材:ok',
      '用户管理:unauthorized', '用户标签:unauthorized', '黑名单:unauthorized',
      '自定义菜单:ok', '模板消息:unauthorized', '客服消息:unauthorized', '群发:ok', '数据统计:unauthorized',
    ],
  );
  assert.equal(report.capabilities.find((capability) => capability.key === 'menu').detail, '尚未创建菜单', '46003 是有权限但没建菜单');
  assert.deepEqual(report.unauthorized, ['用户管理', '用户标签', '黑名单', '模板消息', '客服消息', '数据统计']);
  assert.match(report.note, /未认证/, '应提示多半是未认证账号');
  assert.doesNotMatch(JSON.stringify(report), /oFOLLOWER_SECRET/, '自检结果不应带出粉丝数据');

  // 探测会真实打到用户的公众号上，只能用这一份人工确认过的只读接口清单
  assert.deepEqual(probed.map((probe) => probe.path), [
    '/cgi-bin/draft/count',
    '/cgi-bin/freepublish/batchget',
    '/cgi-bin/material/get_materialcount',
    '/cgi-bin/user/get',
    '/cgi-bin/tags/get',
    '/cgi-bin/tags/members/getblacklist',
    '/cgi-bin/menu/get',
    '/cgi-bin/template/get_all_private_template',
    '/cgi-bin/customservice/getkflist',
    '/cgi-bin/message/mass/speed/get',
    '/datacube/getusersummary',
  ]);
  const datacube = probed.find((probe) => probe.path === '/datacube/getusersummary');
  const beijingYesterday = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date(Date.now() - 86400000));
  assert.deepEqual(datacube.data, { begin_date: beijingYesterday, end_date: beijingYesterday });

  // 所有接口都报 IP 不在白名单：这是部署问题，不是权限问题
  const blocked = jsonOf(await accountMcpTool.handler({ action: 'check_capabilities' }, {
    probe: async () => ({ errcode: 40164, errmsg: 'invalid ip, not in whitelist' }),
  }));
  assert.equal(blocked.ipWhitelist, false);
  assert.match(blocked.note, /白名单/);

  // 网络层失败不能被当成「无权限」
  const flaky = jsonOf(await accountMcpTool.handler({ action: 'check_capabilities' }, {
    probe: async () => { throw new Error('timeout of 30000ms exceeded'); },
  }));
  assert.ok(flaky.capabilities.every((capability) => capability.status === 'unknown'));
  assert.equal(flaky.capabilities[0].detail, 'timeout of 30000ms exceeded');
  console.log('✓ 14. 权限自检：区分可用 / 无权限 / IP 白名单 / 网络失败');
}

// ---------- 15. 正文图片上传失败时带出微信的错误 ----------
{
  await assert.rejects(
    () => draftMcpTool.handler({
      action: 'add',
      articles: [{ title: 'T', markdown: `![x](${DATA_URI})`, thumbMediaId: 'THUMB' }],
    }, {
      post: async (url) => (url === '/cgi-bin/media/uploadimg'
        ? { errcode: 45001, errmsg: 'media size out of limit' }
        : { media_id: 'DRAFT_ID' }),
    }),
    (error) => /45001/.test(error.message) && /media size out of limit/.test(error.message),
    '上传失败应带出微信的错误码和原文',
  );
  console.log('✓ 15. 正文图片上传失败时带出微信的错误码与原文');
}

// ---------- 16. 读取图片素材：以 MCP image 返回，调用方能直接看到图 ----------
{
  const { WechatApiClient } = await import(path.join(root, 'dist/src/wechat/api-client.js'));
  const { permanentMediaTool } = await import(path.join(root, 'dist/src/mcp-tool/tools/permanent-media-tool.js'));
  const { mediaUploadTool } = await import(path.join(root, 'dist/src/mcp-tool/tools/media-upload-tool.js'));

  const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('jpeg-bytes')]);
  const got = await permanentMediaTool.handler({ action: 'get', mediaId: 'IMG' }, {
    getPermanentMaterial: async () => ({ binary: true, buffer: JPEG, contentType: 'image/jpeg' }),
  });
  assert.deepEqual(JSON.parse(got.content[0].text), {
    action: 'get', mediaId: 'IMG', type: 'image', mimeType: 'image/jpeg', size: JPEG.length,
  });
  assert.equal(got.content[1].type, 'image');
  assert.equal(got.content[1].mimeType, 'image/jpeg');
  assert.ok(Buffer.from(got.content[1].data, 'base64').equals(JPEG), '图片字节应原样以 Base64 返回');

  // 微信没给 Content-Type 时按文件头判断
  const temp = await mediaUploadTool.handler({ action: 'get', mediaId: 'TMP' }, {
    getMedia: async () => ({ binary: true, buffer: PNG, contentType: '' }),
  });
  assert.equal(temp.content[1].mimeType, 'image/png');
  assert.ok(Buffer.from(temp.content[1].data, 'base64').equals(PNG));

  // 语音等二进制没有对应的 MCP 内容类型：如实标记为不支持，不能看起来像成功
  const voice = await mediaUploadTool.handler({ action: 'get', mediaId: 'V' }, {
    getMedia: async () => ({ binary: true, buffer: Buffer.from('audio-bytes'), contentType: 'audio/amr' }),
  });
  assert.equal(voice.isError, true);
  assert.equal(JSON.parse(voice.content[0].text).supported, false);

  // 临时视频素材微信返回的是 JSON（下载地址），原样给出
  const video = jsonOf(await mediaUploadTool.handler({ action: 'get', mediaId: 'VID' }, {
    getMedia: async () => ({ video_url: 'https://mmbiz.qpic.cn/v.mp4' }),
  }));
  assert.equal(video.videoUrl, 'https://mmbiz.qpic.cn/v.mp4');

  // 真实客户端：二进制带着 Content-Type 返回，JSON 错误照常抛出
  const client = new WechatApiClient({ getConfigRevision: () => 0, getAccessToken: async () => ({ accessToken: 'T' }) });
  client.httpClient.defaults.adapter = async (config) => ({
    data: JPEG, status: 200, statusText: 'OK', headers: { 'content-type': 'image/jpeg' }, config,
  });
  const binary = await client.getPermanentMaterial('M');
  assert.ok(binary.buffer.equals(JPEG));
  assert.equal(binary.contentType, 'image/jpeg');

  client.httpClient.defaults.adapter = async (config) => ({
    data: Buffer.from(JSON.stringify({ errcode: 40007, errmsg: 'invalid media_id' })),
    status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, config,
  });
  await assert.rejects(() => client.getMedia('MISSING'), /40007/, '不存在的素材应带出微信的错误码');
  console.log('✓ 16. 读取图片素材以 MCP image 返回；语音标记不支持；视频给出下载地址');
}

// ---------- 17. 默认使用稳定版 token，被拒绝时强制换新 ----------
{
  const { default: axios } = await import('axios');
  const { AuthManager } = await import(path.join(root, 'dist/src/auth/auth-manager.js'));
  const { mkdtemp, rm } = await import('node:fs/promises');
  const dir = await mkdtemp(path.join(tmpdir(), 'wechat-mcp-token-'));
  const previousEnv = Object.fromEntries(['DB_PATH', 'WECHAT_MCP_SECRET_KEY', 'WECHAT_STABLE_TOKEN'].map((key) => [key, process.env[key]]));
  const originalPost = axios.post;
  const originalGet = axios.get;
  process.env.DB_PATH = path.join(dir, 'test.db');
  process.env.WECHAT_MCP_SECRET_KEY = 'test-only-key';
  try {
    const posts = [];
    axios.post = async (url, body) => {
      posts.push({ url, body });
      return { data: { access_token: body.force_refresh ? 'FRESH' : 'STABLE', expires_in: 7200 } };
    };
    axios.get = async (url) => { posts.push({ url }); return { data: { access_token: 'LEGACY', expires_in: 7200 } }; };

    // 不设置环境变量：官方推荐稳定版接口，多实例之间不会互相顶掉 token
    delete process.env.WECHAT_STABLE_TOKEN;
    const manager = new AuthManager();
    await manager.initialize();
    await manager.setConfig({ appId: 'wx1234567890abcdef', appSecret: '0123456789abcdef0123456789abcdef' });
    assert.equal((await manager.getAccessToken()).accessToken, 'STABLE');
    assert.match(posts.at(-1).url, /stable_token$/);

    // 缓存的 token 被微信拒绝，但普通模式又发回同一个：必须强制刷新，否则会一直卡在同一个坏 token 上
    const replaced = await manager.refreshAccessTokenOnce('STABLE');
    assert.equal(replaced.accessToken, 'FRESH');
    assert.equal(posts.at(-1).body.force_refresh, true);

    // 显式关闭才走旧接口
    process.env.WECHAT_STABLE_TOKEN = 'false';
    const legacy = new AuthManager();
    await legacy.initialize();
    await legacy.setConfig({ appId: 'wx1234567890abcdef', appSecret: '0123456789abcdef0123456789abcdef' });
    assert.equal((await legacy.getAccessToken()).accessToken, 'LEGACY');
    assert.match(posts.at(-1).url, /cgi-bin\/token$/);
    await legacy.dispose();
    await manager.dispose();
  } finally {
    axios.post = originalPost;
    axios.get = originalGet;
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
  console.log('✓ 17. 默认使用稳定版 token；被拒绝的 token 会被强制换新');
}

console.log('\n全部检查通过。');
