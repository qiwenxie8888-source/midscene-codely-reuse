// 小游戏自动化冒烟 —— 每天 13:00 定时回归
//
// 为什么执行目录固定为 C:\midscene-reuse-codely：
//   项目依赖 .env、.venv、node_modules、link:C:\midscene-fix 和真机，
//   这些都不在仓库里，clone 到 workspace 也跑不起来。
//   Jenkins 这里只负责「读流水线定义」，真正的执行切回固定目录。
pipeline {
  agent any

  options {
    // 整套冒烟 + 真机进入可能 15-30 分钟，留足余量
    timeout(time: 90, unit: 'MINUTES')
    // 只有一台真机，禁止同一 Job 并发
    disableConcurrentBuilds()
    // 保留最近 30 次构建（含报告与截图），更早的自动清理
    buildDiscarder(logRotator(numToKeepStr: '30'))
  }

  triggers {
    // 每天 13:00（Jenkins 使用 JVM 时区，本机为 Asia/Shanghai）
    cron('0 13 * * *')
  }

  stages {
    stage('冒烟') {
      steps {
        // 飞书凭据存在 Jenkins Credentials 里（Secret text），
        // 这里只引用 ID，值由 withCredentials 注入环境变量，日志自动脱敏。
        // 换 Jenkins / 换群时只需要在目标 Jenkins 里建同名凭据，不用改这个文件。
        withCredentials([
          string(credentialsId: 'FEISHU_WEBHOOK', variable: 'FEISHU_WEBHOOK'),
          string(credentialsId: 'FEISHU_SECRET', variable: 'FEISHU_SECRET')
        ]) {
          script {
            // returnStatus: true —— 拿到退出码而不是直接抛异常，
            // 这样才能把 0/1/2 映射成 绿/红/黄
            def code = bat(returnStatus: true, script: '''
              cd /d C:\\midscene-reuse-codely
              set NODE_ENV=
              node scripts\\run-full.mjs --project smoke --files games/douyin/edge-space/smoke/01-enter-game.yaml
            ''')

            if (code == 2) {
              // 环境/配置异常：设备掉线、模型连不上、用例没执行
              currentBuild.result = 'UNSTABLE'
              echo '环境/配置异常：设备、模型或依赖问题，查看控制台日志'
            } else if (code != 0) {
              // 有用例失败（exit 1）
              error("用例失败（exit=${code}）")
            }
          }
        }
      }
    }
  }
}
