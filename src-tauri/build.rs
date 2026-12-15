fn main() {
    tauri_build::build();
    // 可执行文件与安装包里嵌入的图标由构建脚本从 icons/icon.ico 编成资源；上游只盯 tauri.conf.json，
    // 图标文件变了构建脚本不会重跑，旧图标会留在新产物里。主图文件也一并盯上：它一变就重生成 .ico。
    println!("cargo:rerun-if-changed=icons/icon.ico");
    println!("cargo:rerun-if-changed=icons/icon-master.svg");
}
