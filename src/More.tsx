import { Settings } from './Library';
import type { Props } from './ui';

/** 兼容旧 more 路由：直接呈现新版圆角暖石【设置】页。 */
export function More(props: Props) {
  return <Settings {...props} />;
}
