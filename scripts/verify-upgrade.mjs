/**
 * 升级改动自检脚本（无框架依赖，直接跑 dist 产物）
 *
 *   npm run build && node scripts/verify-upgrade.mjs
 *
 * 覆盖：
 *  1. 草稿 news 字段映射
 *  2. 草稿 newspic + 商品卡 + 封面裁剪映射
 *  3. news 缺封面 / newspic 缺图片的跨字段校验
 *  4. 发表内容统计接口的「日期跨度仅 1 天」守卫
 *  5. 发布状态码映射
 *  6. 草稿 get → update 往返不丢字段
 *  7. 上游失败（WAF / 5xx / 超时 / 非 JSON）的错误文案
 *  8. datacube 接口走 POST /datacube/<name>，日期在 JSON body
 *  9. 发布删除使用 article_id + index，publish_id 数字可 round-trip
 * 10. 域工具重名动作按限定名分发
 */
import assert from 'node:assert/strict';
import axios from 'axios';
import CryptoJS from 'crypto-js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const { draftMcpTool } = await import('../dist/src/mcp-tool/tools/draft-tool.js');
const { statisticsMcpTool } = await import('../dist/src/mcp-tool/tools/statistics-tool.js');
const { publishMcpTool } = await import('../dist/src/mcp-tool/tools/publish-tool.js');

/** 记录最后一次 POST 的 fake apiClient */
function fakeClient(response = {}) {
  const calls = [];
  return {
    calls,
    post: async (path, data) => {
      calls.push({ path, data });
      return response;
    },
  };
}

// ---------- 1. news 字段映射 ----------
{
  const client = fakeClient({ media_id: 'MEDIA' });
  await draftMcpTool.handler({
    action: 'add',
    articles: [{
      title: '标题',
      content: '<p>正文</p>',
      thumbMediaId: 'THUMB',
      contentSourceUrl: 'https://example.com',
    }],
  }, client);

  const article = client.calls[0].data.articles[0];
  assert.equal(article.article_type, 'news', 'article_type 应默认为 news');
  assert.equal(article.title, '标题');
  assert.equal(article.thumb_media_id, 'THUMB');
  assert.equal(article.content_source_url, 'https://example.com');
  assert.equal(client.calls[0].path, '/cgi-bin/draft/add');
  console.log('✓ 1. news 字段映射');
}

// ---------- 2. newspic + 商品卡 + 封面裁剪 ----------
{
  const client = fakeClient({ media_id: 'MEDIA' });
  await draftMcpTool.handler({
    action: 'add',
    articles: [{
      articleType: 'newspic',
      title: '图文消息',
      content: '正文',
      imageInfo: { imageList: [{ imageMediaId: 'IMG1' }, { imageMediaId: 'IMG2' }] },
      coverInfo: { cropPercentList: [{ ratio: '1_1', x1: '0', y1: '0', x2: '1', y2: '1' }] },
      productInfo: { footerProductInfo: { productKey: 'PRODUCT_KEY' } },
    }],
  }, client);

  const article = client.calls[0].data.articles[0];
  assert.equal(article.article_type, 'newspic');
  assert.deepEqual(article.image_info, {
    image_list: [{ image_media_id: 'IMG1' }, { image_media_id: 'IMG2' }],
  });
  assert.equal(article.cover_info.crop_percent_list[0].ratio, '1_1');
  assert.deepEqual(article.product_info, {
    footer_product_info: { product_key: 'PRODUCT_KEY' },
  });
  assert.equal(article.thumb_media_id, undefined, 'newspic 不应带 thumb_media_id');
  console.log('✓ 2. newspic + 商品卡 + 封面裁剪映射');
}

// ---------- 3. 跨字段校验 ----------
{
  await assert.rejects(
    () => draftMcpTool.handler({
      action: 'add',
      articles: [{ title: 'T', content: 'C' }],
    }, fakeClient()),
    /thumbMediaId/,
    'news 缺封面应报错'
  );

  await assert.rejects(
    () => draftMcpTool.handler({
      action: 'add',
      articles: [{ articleType: 'newspic', title: 'T', content: 'C' }],
    }, fakeClient()),
    /imageInfo/,
    'newspic 缺图片应报错'
  );
  console.log('✓ 3. 跨字段校验');
}

// ---------- 4. 发表内容统计的日期跨度守卫 ----------
{
  await assert.rejects(
    () => statisticsMcpTool.handler({
      action: 'get_article_read',
      beginDate: '2026-01-01',
      endDate: '2026-01-05',
    }, fakeClient({ list: [] })),
    /仅支持查询 1 天/,
    '超过 1 天应报错'
  );

  const client = fakeClient();
  client.getArticleRead = async (beginDate, endDate) => {
    client.calls.push({ method: 'getArticleRead', beginDate, endDate });
    return { list: [], is_delay: false };
  };
  await statisticsMcpTool.handler({
    action: 'get_article_read',
    beginDate: '2026-01-01',
    endDate: '2026-01-01',
  }, client);
  assert.deepEqual(client.calls[0], {
    method: 'getArticleRead', beginDate: '2026-01-01', endDate: '2026-01-01',
  });

  await assert.rejects(
    () => statisticsMcpTool.handler({
      action: 'get_article_read',
      beginDate: '2025-10-31',
      endDate: '2025-10-31',
    }, fakeClient({ list: [] })),
    /2025-11-01/,
    '发表内容数据起始日之前的查询应显式报错'
  );
  console.log('✓ 4. 发表内容统计日期守卫');
}

// ---------- 5. 发布状态码映射 ----------
{
  const client = fakeClient({ publish_id: 'P1', publish_status: 1, fail_idx: [1] });
  const result = await publishMcpTool.handler({ action: 'get', publishId: 'P1' }, client);
  const text = result.content[0].text;
  assert.match(text, /发布中/, 'status=1 应为「发布中」');
  assert.doesNotMatch(text, /undefined/, '不应出现 undefined');

  const okClient = fakeClient({
    publish_id: 'P1',
    publish_status: 0,
    article_detail: { count: 1, item: [{ idx: 1, article_url: 'https://example.com/a' }] },
    fail_idx: [],
  });
  const okResult = await publishMcpTool.handler({ action: 'get', publishId: 'P1' }, okClient);
  assert.match(okResult.content[0].text, /成功/);
  assert.match(okResult.content[0].text, /https:\/\/example\.com\/a/);
  console.log('✓ 5. 发布状态码映射');
}

// ---------- 6. 草稿 get → update 往返 ----------
{
  const stored = {
    news_item: [{
      title: '标题',
      author: '作者',
      digest: '摘要',
      content: '<p>正文</p>',
      content_source_url: 'https://example.com',
      thumb_media_id: 'THUMB',
      show_cover_pic: 1,
      need_open_comment: 1,
      only_fans_can_comment: 1,
      article_type: 'news',
      cover_info: { crop_percent_list: [{ ratio: '1_1', x1: '0', y1: '0', x2: '1', y2: '1' }] },
      product_info: { footer_product_info: { product_key: 'PRODUCT_KEY' } },
    }],
    create_time: 1,
    update_time: 2,
  };

  const calls = [];
  const client = {
    post: async (path, data) => {
      calls.push({ path, data });
      return path === '/cgi-bin/draft/get' ? stored : {};
    },
  };

  const got = await draftMcpTool.handler({ action: 'get', mediaId: 'M' }, client);
  const article = JSON.parse(got.content[0].text).articles[0];
  await draftMcpTool.handler({ action: 'update', mediaId: 'M', index: 0, articles: [article] }, client);

  // update 是合并更新，会先自己调一次 draft/get：这里只看最后发出的那次请求
  const update = calls.at(-1);
  const sent = update.data.articles;
  assert.equal(update.path, '/cgi-bin/draft/update');
  assert.equal(sent.need_open_comment, 1, 'get 输出的评论开关应能回填 update');
  assert.equal(sent.only_fans_can_comment, 1);
  assert.deepEqual(sent.cover_info.crop_percent_list[0], { ratio: '1_1', x1: '0', y1: '0', x2: '1', y2: '1' });
  assert.deepEqual(sent.product_info, { footer_product_info: { product_key: 'PRODUCT_KEY' } });
  console.log('✓ 6. 草稿 get → update 往返保留字段');
}

// ---------- 7. 上游失败的错误文案 ----------
{
  const { WechatApiClient } = await import('../dist/src/wechat/api-client.js');
  const client = new WechatApiClient({
    getConfigRevision: () => 0,
    getAccessToken: async () => ({ accessToken: 'T' }),
    getAppId: () => 'wx',
  });
  const handlers = client.httpClient.interceptors.response.handlers[0];

  const captured = (fn) => {
    try {
      fn();
    } catch (error) {
      return error;
    }
    assert.fail('应当抛出错误');
  };

  const makeErr = (status, data) => ({
    message: `Request failed with status code ${status}`,
    response: { status, data },
    config: { method: 'post', url: '/cgi-bin/draft/update?access_token=SECRET' },
  });

  const waf = captured(() => handlers.rejected(makeErr(501, '<html>waf.tencent.com</html>')));
  assert.match(waf.message, /WAF/);
  assert.match(waf.message, /未产生修改/);
  assert.doesNotMatch(waf.message, /SECRET/, '错误文案不能带 access_token');

  const gateway = captured(() => handlers.rejected(makeErr(504, '<html>gateway</html>')));
  assert.match(gateway.message, /可能已执行/);

  const noResponse = captured(() => handlers.rejected({
    message: 'timeout of 30000ms exceeded',
    config: { method: 'post', url: '/cgi-bin/draft/add?access_token=SECRET' },
  }));
  assert.match(noResponse.message, /没有收到完整响应/);

  // fulfilled 拦截器是 async（token 失效重试需要 await），失败以 rejected Promise 返回
  const nonJson = await handlers.fulfilled({
    status: 200, data: '<html>ok</html>', config: { method: 'post', url: '/cgi-bin/draft/add' },
  }).then(() => assert.fail('应当抛出错误'), (error) => error);
  assert.match(nonJson.message, /不是 JSON/);

  const nonJsonGet = await handlers.fulfilled({
    status: 200, data: '<html>gateway</html>', config: { method: 'get', url: '/cgi-bin/user/get' },
  }).then(() => assert.fail('应当抛出错误'), (error) => error);
  assert.match(nonJsonGet.message, /不是 JSON/, 'GET 返回 HTML 也必须报错，不能当成空结果');

  console.log('✓ 7. 上游失败文案');
}

// ---------- 8. datacube 请求形态 ----------
{
  const { WechatApiClient } = await import('../dist/src/wechat/api-client.js');
  const seen = [];
  const client = new WechatApiClient({
    getConfigRevision: () => 0,
    getAccessToken: async () => ({ accessToken: 'T' }),
    getAppId: () => 'wx',
  });
  client.httpClient.defaults.adapter = async (config) => {
    seen.push({ method: config.method, url: config.url, data: config.data });
    return { data: { list: [] }, status: 200, statusText: 'OK', headers: {}, config };
  };

  await client.getBizSummary('2026-01-01', '2026-01-02');
  assert.equal(seen[0].method, 'post', 'datacube 必须用 POST');
  assert.ok(seen[0].url.startsWith('/datacube/getbizsummary'), `路径应为 /datacube/...，实际 ${seen[0].url}`);
  assert.deepEqual(JSON.parse(seen[0].data), {
    begin_date: '2026-01-01', end_date: '2026-01-02',
  });

  // 「昨日」必须按北京时间判断，不能跟随 host 本地时区
  const shToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' }).format(new Date());
  await assert.rejects(
    () => client.getBizSummary(shToday, shToday),
    /最晚为昨日/,
    '北京时间当天必须被拒绝'
  );
  console.log('✓ 8. datacube 请求形态（含北京时间昨日守卫）');
}

// ---------- 9. 发布删除与 publish_id 类型 ----------
{
  const calls = [];
  const client = {
    post: async (path, data) => { calls.push({ path, data }); return { publish_status: 0 }; },
  };

  await publishMcpTool.handler({ action: 'delete', articleId: 'ART', index: 2 }, client);
  assert.equal(calls[0].path, '/cgi-bin/freepublish/delete');
  assert.deepEqual(calls[0].data, { article_id: 'ART', index: 2 });

  await assert.rejects(
    () => publishMcpTool.handler({ action: 'delete', articleId: 'ART' }, client),
    /index/,
    '删除必须显式提供 index，避免误删全部文章'
  );

  await publishMcpTool.handler({ action: 'get', publishId: 42 }, client);
  assert.deepEqual(calls[1].data, { publish_id: '42' }, 'submit 返回的数字 publish_id 应可回传 get');
  console.log('✓ 9. 发布删除 article_id + index / publish_id round-trip');
}

// ---------- 10. 域工具重名动作 ----------
{
  const { domainTools } = await import('../dist/src/mcp-tool/domains.js');
  const contentWrite = domainTools.find((t) => t.name === 'wechat_content_write');

  const ops = contentWrite.inputSchema.action.options;
  assert.equal(new Set(ops).size, ops.length, '域工具 action 不应重名');
  assert.ok(ops.includes('draft_delete') && ops.includes('publish_delete'), '重名动作应带限定前缀');

  const calls = [];
  const client = {
    post: async (path, data) => { calls.push({ path, data }); return {}; },
    get: async (path) => { calls.push({ path }); return {}; },
  };

  await contentWrite.handler({ action: 'publish_delete', articleId: 'A', index: 1 }, client);
  assert.equal(calls[0].path, '/cgi-bin/freepublish/delete');

  await contentWrite.handler({ action: 'draft_delete', mediaId: 'M' }, client);
  assert.equal(calls[1].path, '/cgi-bin/draft/delete');

  await assert.rejects(
    () => contentWrite.handler({ action: 'delete', mediaId: 'M' }, client),
    /限定名/,
    '裸重名动作应提示限定名'
  );
  console.log('✓ 10. 域工具重名动作按限定名分发');
}

// ---------- 11. 本地文件路径校验 ----------
{
  const { validateFilePath } = await import('../dist/src/utils/validation.js');
  const { mkdtempSync, writeFileSync, symlinkSync, realpathSync } = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');

  const dir = mkdtempSync(path.join(os.tmpdir(), 'wechat-mcp-path-'));
  const media = path.join(dir, 'image.jpg');
  writeFileSync(media, 'x');
  assert.equal(validateFilePath(media), realpathSync(media), '普通媒体文件应允许');

  const hidden = path.join(dir, '.env');
  writeFileSync(hidden, 'SECRET');
  assert.throws(() => validateFilePath(hidden), /隐藏/, '隐藏文件应拒绝');

  const link = path.join(dir, 'link.jpg');
  symlinkSync(hidden, link);
  assert.throws(() => validateFilePath(link), /隐藏/, '符号链接指向隐藏文件应拒绝');

  assert.throws(() => validateFilePath(path.join(dir, 'nope.jpg')), /不存在/, '不存在的文件应拒绝');
  assert.throws(() => validateFilePath(`${dir}/../image.jpg`), /父目录/, '.. 应拒绝');
  assert.throws(() => validateFilePath(dir), /普通文件/, '目录应拒绝');
  console.log('✓ 11. 本地文件路径校验（隐藏文件与符号链接）');
}

// ---------- 12. rid 详情脱敏 ----------
{
  const { accountMcpTool } = await import('../dist/src/mcp-tool/tools/account-tool.js');
  const client = {
    getRidInfo: async () => ({
      request: {
        invoke_time: 1,
        cost_in_ms: 2,
        request_url: 'https://api.weixin.qq.com/cgi-bin/x?access_token=SECRET&a=1',
        request_body: '{"access_token":"SECRET2","b":1}',
        response_body: 'ok',
        client_ip: '1.2.3.4',
      },
    }),
  };
  const result = await accountMcpTool.handler({ action: 'get_rid_info', rid: 'R' }, client);
  const text = result.content[0].text;
  assert.doesNotMatch(text, /SECRET2?/, 'rid 详情不能回传 access_token');
  assert.match(text, /access_token=\*\*\*/);
  assert.match(text, /\\"access_token\\":\\"\*\*\*\\"/);
  console.log('✓ 12. rid 详情对 access_token 脱敏');
}

// ---------- 13. 域工具合并 schema 与库入口 ----------
{
  const { z } = await import('zod');
  const { domainTools } = await import('../dist/src/mcp-tool/domains.js');

  // 合并 schema 不能把某个动作的必填参数强加给同域其他动作（messaging_read 曾被 scene 卡死）
  const messagingRead = domainTools.find((t) => t.name === 'wechat_messaging_read');
  const parsed = z.object(messagingRead.inputSchema).safeParse({ action: 'get_all_templates' });
  assert.ok(parsed.success, `messaging_read 不应强制无关参数: ${parsed.error?.message}`);

  // package.json main/types 指向的库入口必须真能 import，且不能在导入时执行 CLI
  const lib = await import('../dist/src/index.js');
  assert.equal(typeof lib.initWechatMcpServer, 'function', '库入口应可导入');
  console.log('✓ 13. 域工具合并 schema 可选化 / 库入口可导入');
}

// ---------- 14. token 失效自动刷新重试 ----------
{
  const { WechatApiClient } = await import('../dist/src/wechat/api-client.js');
  let token = 'OLD';
  let refreshes = 0;
  const auth = {
    getConfigRevision: () => 0,
    getAccessToken: async () => ({ accessToken: token, expiresIn: 7200, expiresAt: Date.now() + 7200000 }),
    refreshAccessTokenOnce: async (used) => {
      if (used && used !== token) {
        return { accessToken: token, expiresIn: 7200, expiresAt: Date.now() + 7200000 };
      }
      refreshes++;
      token = 'NEW';
      return { accessToken: token, expiresIn: 7200, expiresAt: Date.now() + 7200000 };
    },
  };

  const client = new WechatApiClient(auth);
  const seen = [];
  client.httpClient.defaults.adapter = async (config) => {
    seen.push(config.url);
    const data = seen.length === 1
      ? { errcode: 40001, errmsg: 'invalid credential' }
      : { errcode: 0, ok: true };
    return { data, status: 200, statusText: 'OK', headers: {}, config };
  };

  const res = await client.httpClient.get('/cgi-bin/test');
  assert.equal(refreshes, 1, 'token 失效应刷新一次');
  assert.equal(seen.length, 2, '应只重试一次');
  assert.match(seen[0], /access_token=OLD/);
  assert.match(seen[1], /access_token=NEW/);
  assert.equal(res.data.ok, true);
  console.log('✓ 14. token 失效（40001）自动刷新并重试一次');

  // multipart body 是单次可读流：只刷新 token，不重放（否则会发出空 body）
  let token2 = 'OLD2';
  let refreshes2 = 0;
  const client2 = new WechatApiClient({
    getConfigRevision: () => 0,
    getAccessToken: async () => ({ accessToken: token2, expiresIn: 7200, expiresAt: Date.now() + 7200000 }),
    refreshAccessTokenOnce: async () => {
      refreshes2++;
      token2 = 'NEW2';
      return { accessToken: token2, expiresIn: 7200, expiresAt: Date.now() + 7200000 };
    },
  });
  const { default: FormDataPkg } = await import('form-data');
  const fd = new FormDataPkg();
  fd.append('media', Buffer.from('x'), 'x.jpg');
  let calls2 = 0;
  client2.httpClient.defaults.adapter = async (config) => {
    calls2++;
    return { data: { errcode: 40001, errmsg: 'invalid credential' }, status: 200, statusText: 'OK', headers: {}, config };
  };
  await client2.httpClient.post('/cgi-bin/media/upload?type=image', fd, { headers: fd.getHeaders() });
  assert.equal(calls2, 1, 'form-data 不应被重放');
  assert.equal(refreshes2, 1, 'form-data 场景也应刷新 token 供后续调用');

  // arraybuffer 响应里的 40001 也要识别并重试
  let token3 = 'OLD3';
  const client3 = new WechatApiClient({
    getConfigRevision: () => 0,
    getAccessToken: async () => ({ accessToken: token3, expiresIn: 7200, expiresAt: Date.now() + 7200000 }),
    refreshAccessTokenOnce: async () => {
      token3 = 'NEW3';
      return { accessToken: token3, expiresIn: 7200, expiresAt: Date.now() + 7200000 };
    },
  });
  let calls3 = 0;
  client3.httpClient.defaults.adapter = async (config) => {
    calls3++;
    const body = calls3 === 1 ? Buffer.from('{"errcode":40001}') : Buffer.from('{"ok":true}');
    return { data: body, status: 200, statusText: 'OK', headers: { 'content-type': 'application/json' }, config };
  };
  const res3 = await client3.httpClient.post(
    '/cgi-bin/material/get_material', { media_id: 'M' }, { responseType: 'arraybuffer' }
  );
  assert.equal(calls3, 2, 'arraybuffer 的 40001 应重试一次');
  assert.equal(res3.data.toString(), '{"ok":true}');
  console.log('✓ 14b. 流式 body 不重放 / arraybuffer 错误可重试');
}

// ---------- 15. search_actions 分页与跨工具参数类型 ----------
{
  const { z } = await import('zod');
  const { domainTools } = await import('../dist/src/mcp-tool/domains.js');
  const { searchActionsTool } = await import('../dist/src/mcp-tool/tools/meta-tools.js');

  const page1 = JSON.parse((await searchActionsTool.handler({ query: 'wechat', limit: 20 }, {})).content[0].text);
  assert.equal(page1.returned, 20, '应返回 limit 条');
  // 关键词 wechat 出现在每个动作 ID 里，所以匹配数就是目录总数
  const { ACTION_CATALOG } = await import('../dist/src/mcp-tool/registry.js');
  assert.equal(page1.matched, ACTION_CATALOG.length, 'matched 应为截断前的真实匹配数');
  assert.equal(page1.truncated, true, '还有下一页时应标记 truncated');

  const page2 = JSON.parse((await searchActionsTool.handler({ query: 'wechat', limit: 20, offset: 20 }, {})).content[0].text);
  assert.equal(page2.offset, 20);
  assert.notDeepEqual(page2.actions.map((a) => a.id), page1.actions.map((a) => a.id), 'offset 应换页');

  await assert.rejects(
    () => searchActionsTool.handler({ query: '   ' }, {}),
    /不能为空/,
    '空白关键词应拒绝，而不是返回随机 20 条'
  );

  // 同名参数在不同工具里类型不同：toUser 在模板消息是 string、群发是 string[]
  const messagingWrite = domainTools.find((t) => t.name === 'wechat_messaging_write');
  const parsed = z.object(messagingWrite.inputSchema).safeParse({
    action: 'send_by_openid', toUser: ['a', 'b'],
  });
  assert.ok(parsed.success, `send_by_openid 应接受 openid 数组: ${parsed.error?.message}`);
  console.log('✓ 15. search_actions 分页 / 合并 schema 类型 union');
}

// ---------- 16. 微信文档字段限制与永久图文校验 ----------
{
  const { articleTitleSchema, articleContentSchema } = await import('../dist/src/utils/validation.js');
  assert.equal(articleTitleSchema.safeParse('字'.repeat(32)).success, true);
  assert.equal(articleTitleSchema.safeParse('字'.repeat(33)).success, false, '标题上限 32 字');
  assert.equal(articleContentSchema.safeParse('a'.repeat(19999)).success, true);
  assert.equal(articleContentSchema.safeParse('a'.repeat(20000)).success, false, '正文必须少于 2 万字符');

  const { permanentMediaTool } = await import('../dist/src/mcp-tool/tools/permanent-media-tool.js');
  await assert.rejects(
    () => permanentMediaTool.handler({ action: 'add', type: 'news', articles: [{ title: 'T', content: 'C' }] }, {}),
    /thumbMediaId/,
    '永久图文缺封面应本地报错'
  );
  await assert.rejects(
    () => permanentMediaTool.handler({
      action: 'add', type: 'news',
      articles: [{ articleType: 'newspic', title: 'T', content: 'C', imageInfo: { imageList: [{ imageMediaId: 'M' }] } }],
    }, {}),
    /newspic/,
    '永久图文接口不接受 newspic'
  );
  console.log('✓ 16. 文档字段限制 / 永久图文 news 校验');
}

// ---------- 17. 账号切换与 token 刷新的并发顺序 ----------
{
  const { AuthManager } = await import('../dist/src/auth/auth-manager.js');
  const { WechatApiClient } = await import('../dist/src/wechat/api-client.js');
  const dir = await mkdtemp(join(tmpdir(), 'wechat-auth-'));
  const previousEnv = Object.fromEntries(
    ['DB_PATH', 'WECHAT_MCP_SECRET_KEY', 'WECHAT_STABLE_TOKEN'].map(key => [key, process.env[key]]),
  );
  process.env.DB_PATH = join(dir, 'test.db');
  process.env.WECHAT_MCP_SECRET_KEY = 'test-only-key';
  process.env.WECHAT_STABLE_TOKEN = '0';
  const originalGet = axios.get;
  const manager = new AuthManager();
  const configA = { appId: 'app-a', appSecret: 'secret-a' };
  const configB = { appId: 'app-b', appSecret: 'secret-b' };
  try {
    await manager.initialize();
    await manager.setConfig(configA);
    let startToken, finishToken;
    const tokenStarted = new Promise(resolve => { startToken = resolve; });
    const pendingToken = new Promise(resolve => { finishToken = resolve; });
    axios.get = async (_url, options) => {
      if (options.params.appid === configA.appId) {
        startToken();
        await pendingToken;
      }
      return { data: { access_token: `token-${options.params.appid}`, expires_in: 7200 } };
    };

    const oldRead = manager.getAccessToken();
    await tokenStarted;
    const switchAccount = manager.setConfig(configB);
    const newRead = manager.getAccessToken();
    finishToken();
    assert.equal((await oldRead).accessToken, 'token-app-a');
    await switchAccount;
    assert.equal((await newRead).accessToken, 'token-app-b');
    assert.equal((await manager.getStorageManager().getAccessToken()).accessToken, 'token-app-b');

    const client = new WechatApiClient(manager);
    let requestStarted, finishRequest;
    const started = new Promise(resolve => { requestStarted = resolve; });
    const pending = new Promise(resolve => { finishRequest = resolve; });
    let calls = 0;
    client.httpClient.defaults.adapter = async config => {
      calls++;
      requestStarted();
      await pending;
      return { config, status: 200, data: { errcode: 40001 } };
    };
    const request = client.post('/cgi-bin/draft/add', {});
    const rejection = assert.rejects(request, /公众号配置已变更/);
    await started;
    await manager.setConfig(configA);
    finishRequest();
    await rejection;
    assert.equal(calls, 1, '账号切换后不能用新账号重试旧请求');

    const db = new DatabaseSync(process.env.DB_PATH);
    try {
      const { app_secret: encrypted } = db.prepare('SELECT app_secret FROM config WHERE id = 1').get();
      assert.match(encrypted, /^enc:v2:/);
      assert.equal((await manager.getStorageManager().getConfig()).appSecret, configA.appSecret);
      const fields = encrypted.split(':');
      const tag = Buffer.from(fields[4], 'base64url');
      tag[0] ^= 1;
      fields[4] = tag.toString('base64url');
      const updateSecret = db.prepare('UPDATE config SET app_secret = ? WHERE id = 1');
      updateSecret.run(fields.join(':'));
      assert.equal(await manager.getStorageManager().getConfig(), null);

      const legacy = CryptoJS.AES.encrypt(configA.appSecret, process.env.WECHAT_MCP_SECRET_KEY).toString();
      updateSecret.run(`enc:${legacy}`);
      assert.equal((await manager.getStorageManager().getConfig()).appSecret, configA.appSecret);
    } finally {
      db.close();
    }
  } finally {
    axios.get = originalGet;
    await manager.dispose();
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(dir, { recursive: true, force: true });
  }
  console.log('✓ 17. 账号切换期间 token 缓存与重试隔离，新密文校验与旧库兼容');
}

console.log('\n全部检查通过。');
