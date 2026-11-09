/**
 * 检查环境变量是否正确设置
 */

import { config } from 'dotenv';
import { resolve } from 'path';

// 加载根目录的 .env 文件
config({ path: resolve(process.cwd(), '../../.env') });

function checkEnvVars() {
  console.log('======= 环境变量检查 =======\n');

  const apiKey = process.env.BCIFLASH_API_KEY;

  if (!apiKey) {
    console.log('❌ BCIFLASH_API_KEY 未设置\n');
    console.log('请执行以下步骤：');
    console.log('1. 在项目根目录创建 .env 文件');
    console.log('2. 添加以下内容:');
    console.log('   BCIFLASH_API_KEY=your-api-key');
    console.log('3. 联系实验室服务管理员获取 API Key\n');
    process.exit(1);
  }

  console.log('✅ BCIFLASH_API_KEY 已设置');

  if (apiKey === 'your-api-key' || apiKey.includes('your-api-key')) {
    console.log('\n⚠️  警告: API Key 看起来是示例值，请设置真实的 API Key\n');
    process.exit(1);
  }

  console.log('\n✅ 所有环境变量已正确配置！\n');
}

checkEnvVars();
