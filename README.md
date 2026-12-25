# virtual-browser

## 通常利用のブラウザ

SSIMULACRA2の実行にはNode.js 22以上が必要です。

```sh
npm run build:server
npm run build:client
npm run copy:client -- --overwrite
npm start
```

端末で `http://<サーバPCのIPアドレス>:3000/` を開き、対象URLを送信します。
Canvas上をクリック・タップすると、サーバのブラウザへ座標を転送し、更新後のビューポート画像を表示します。
WebSocketは表示中のページと同じホスト・ポートに接続します。自動評価の起動は `npm run evaluation` です。

通常利用のクリック転送は、ローカルHTTPページとChromiumを使って確認できます。

```sh
node --test test/normal-click.test.mjs
```

### URLごとのWebP品質の決定

通常利用では、未計測のリクエストURLに対してLCP通知ごとにビューポートをPNGで撮影します。
リダイレクト後もアドレス欄にはリクエストURLを保持し、再送時に同じ計測結果を使います。
同じ通知に複数の候補が含まれる場合は1枚を共有します。networkidle2で面積が最大の候補を確定し、同面積なら後の候補を選びます。
撮影は通知を受けてから行うため、描画時刻との間に遅延があります。確定時に初めて取得した候補は、その時点で撮影します。

初回は最大候補のPNGからWebPを品質10〜100の10刻みで生成します。
各WebPを復号し、元のPNGと同じ解像度のsRGB画像としてSSIMULACRA2で比較します。
スコア70は、元画像を見ていない平均的な観察者が圧縮による劣化に気づきにくい目安です。
[SSIMULACRA2の評価基準](https://github.com/cloudinary/ssimulacra2/blob/main/README.md)

スコア70以上の最小の品質値を採用します。全水準が70未満なら可逆WebPを使います。
初回は計測結果を保存してから、最大候補のPNGを採用した品質で圧縮して1枚だけ配信します。
再訪時は保存したXPathに対応するLCP通知またはnetworkidle2のうち、先に到達した時点で撮影し、保存した計測結果から選んだ品質で配信します。
LCPが得られない場合や計測失敗時は可逆WebPで配信し、次回のアクセスで再計測します。
すべての接続でブラウザを共有するため、初回計測中に届いた操作は計測完了まで待機します。
ページの内容が変わると、同じ品質値でもスコアは変わります。

サーバーの `json.db` で、最大候補のXPath、面積、描画時刻と各品質値のスコア・サイズを確認できます。
次のSQLは採用する品質値に印を付けます。

```sql
SELECT p.url, p.xpath, p.size, p.start_time, m.quality, m.score,
       m.reference_bytes, m.bytes,
       m.quality = MIN(CASE WHEN m.score >= 70 THEN m.quality END)
         OVER (PARTITION BY m.url) AS selected
FROM webp_measurements m JOIN lcp_profiles p ON p.url = m.url
ORDER BY p.url, m.quality;
```

## Getting started

To make it easy for you to get started with GitLab, here's a list of recommended next steps.

Already a pro? Just edit this README.md and make it your own. Want to make it easy? [Use the template at the bottom](#editing-this-readme)!

## Add your files

- [ ] [Create](https://docs.gitlab.com/ee/user/project/repository/web_editor.html#create-a-file) or [upload](https://docs.gitlab.com/ee/user/project/repository/web_editor.html#upload-a-file) files
- [ ] [Add files using the command line](https://docs.gitlab.com/ee/gitlab-basics/add-file.html#add-a-file-using-the-command-line) or push an existing Git repository with the following command:

```
cd existing_repo
git remote add origin https://gitlab.com/meiji-university/hayakawa-lab/se-members/generation-5/reiya-matsumoto/virtual-browser.git
git branch -M main
git push -uf origin main
```

## Integrate with your tools

- [ ] [Set up project integrations](https://gitlab.com/meiji-university/hayakawa-lab/se-members/generation-5/reiya-matsumoto/virtual-browser/-/settings/integrations)

## Collaborate with your team

- [ ] [Invite team members and collaborators](https://docs.gitlab.com/ee/user/project/members/)
- [ ] [Create a new merge request](https://docs.gitlab.com/ee/user/project/merge_requests/creating_merge_requests.html)
- [ ] [Automatically close issues from merge requests](https://docs.gitlab.com/ee/user/project/issues/managing_issues.html#closing-issues-automatically)
- [ ] [Enable merge request approvals](https://docs.gitlab.com/ee/user/project/merge_requests/approvals/)
- [ ] [Set auto-merge](https://docs.gitlab.com/ee/user/project/merge_requests/merge_when_pipeline_succeeds.html)

## Test and Deploy

Use the built-in continuous integration in GitLab.

- [ ] [Get started with GitLab CI/CD](https://docs.gitlab.com/ee/ci/quick_start/index.html)
- [ ] [Analyze your code for known vulnerabilities with Static Application Security Testing (SAST)](https://docs.gitlab.com/ee/user/application_security/sast/)
- [ ] [Deploy to Kubernetes, Amazon EC2, or Amazon ECS using Auto Deploy](https://docs.gitlab.com/ee/topics/autodevops/requirements.html)
- [ ] [Use pull-based deployments for improved Kubernetes management](https://docs.gitlab.com/ee/user/clusters/agent/)
- [ ] [Set up protected environments](https://docs.gitlab.com/ee/ci/environments/protected_environments.html)

---

# Editing this README

When you're ready to make this README your own, just edit this file and use the handy template below (or feel free to structure it however you want - this is just a starting point!). Thanks to [makeareadme.com](https://www.makeareadme.com/) for this template.

## Suggestions for a good README

Every project is different, so consider which of these sections apply to yours. The sections used in the template are suggestions for most open source projects. Also keep in mind that while a README can be too long and detailed, too long is better than too short. If you think your README is too long, consider utilizing another form of documentation rather than cutting out information.

## Name

Choose a self-explaining name for your project.

## Description

Let people know what your project can do specifically. Provide context and add a link to any reference visitors might be unfamiliar with. A list of Features or a Background subsection can also be added here. If there are alternatives to your project, this is a good place to list differentiating factors.

## Badges

On some READMEs, you may see small images that convey metadata, such as whether or not all the tests are passing for the project. You can use Shields to add some to your README. Many services also have instructions for adding a badge.

## Visuals

Depending on what you are making, it can be a good idea to include screenshots or even a video (you'll frequently see GIFs rather than actual videos). Tools like ttygif can help, but check out Asciinema for a more sophisticated method.

## Installation

Within a particular ecosystem, there may be a common way of installing things, such as using Yarn, NuGet, or Homebrew. However, consider the possibility that whoever is reading your README is a novice and would like more guidance. Listing specific steps helps remove ambiguity and gets people to using your project as quickly as possible. If it only runs in a specific context like a particular programming language version or operating system or has dependencies that have to be installed manually, also add a Requirements subsection.

## Usage

Use examples liberally, and show the expected output if you can. It's helpful to have inline the smallest example of usage that you can demonstrate, while providing links to more sophisticated examples if they are too long to reasonably include in the README.

## Support

Tell people where they can go to for help. It can be any combination of an issue tracker, a chat room, an email address, etc.

## Roadmap

If you have ideas for releases in the future, it is a good idea to list them in the README.

## Contributing

State if you are open to contributions and what your requirements are for accepting them.

For people who want to make changes to your project, it's helpful to have some documentation on how to get started. Perhaps there is a script that they should run or some environment variables that they need to set. Make these steps explicit. These instructions could also be useful to your future self.

You can also document commands to lint the code or run tests. These steps help to ensure high code quality and reduce the likelihood that the changes inadvertently break something. Having instructions for running tests is especially helpful if it requires external setup, such as starting a Selenium server for testing in a browser.

## Authors and acknowledgment

Show your appreciation to those who have contributed to the project.

## License

For open source projects, say how it is licensed.

## Project status

If you have run out of energy or time for your project, put a note at the top of the README saying that development has slowed down or stopped completely. Someone may choose to fork your project or volunteer to step in as a maintainer or owner, allowing your project to keep going. You can also make an explicit request for maintainers.
