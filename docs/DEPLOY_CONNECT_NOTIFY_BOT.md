# Triển khai và kết nối GitHub Notify Bot

Hướng dẫn dành cho chủ sở hữu `duyaivy/github-notifications-bot`. Các giá trị bí mật phải được nhập trực tiếp trong Render, GitHub hoặc trình quản lý mật khẩu, không đưa vào Git hoặc log.

## 1. Chọn phương thức xác thực

| Mục đích | Phương thức | Đích Discord |
|---|---|---|
| ChatGPT / Dot sử dụng custom MCP app với OAuth | Kết nối theo luồng OAuth; nhập **Owner Secret** trên trang phê duyệt | Thread mặc định `chatgpt` nếu không liên kết; nếu chọn khóa Dashboard, đích lấy theo binding phía máy chủ |
| AI agent / MCP client có custom Authorization header | Bearer Dashboard API key | Thread do khóa đó quản lý |
| Tích hợp REST (script, backend) | Bearer Dashboard API key hoặc legacy key | Thread riêng hoặc thread canonical theo credential |

OAuth access token có audience là endpoint `/mcp`; không dùng OAuth token để tự mở quyền REST. Không gửi cả OAuth token và API key cùng lúc. Không dùng Dashboard password hoặc API key làm Owner Secret.

## 2. Kiểm tra môi trường Render

Service dự kiến: `github-discord-notify-bot`. Public URL hiện dùng: `https://github-discord-notify-bot.onrender.com`.

| Biến môi trường | Giá trị / lưu ý |
|---|---|
| `PUBLIC_BASE_URL` | HTTPS origin chính xác, ví dụ URL nói trên; không thêm `/mcp`, `/dashboard`, query hoặc fragment |
| `OAUTH_OWNER_SECRET` | Secret phê duyệt riêng, không rỗng; giữ giá trị đã dùng nếu vẫn an toàn. Chỉ tạo mới khi chưa có hoặc có kế hoạch rotation |
| `DASHBOARD_OWNER_PASSWORD_HASH` | Hash `scrypt:...` của mật khẩu quản trị, không phải mật khẩu thô |
| `DASHBOARD_KEY_PEPPER` | 64 ký tự hex. **Giữ nguyên giữa các lần deploy**, nếu đổi, các Dashboard key đã cấp không còn xác thực được |
| `GITHUB_WEBHOOK_SECRET` | Khớp với secret của GitHub App |
| `DISCORD_BOT_TOKEN` | Bot token hiện tại, không phải Discord user token |
| `DISCORD_CHANNEL_ID` | Channel nhận GitHub notifications |
| `DISCORD_GUILD_ID` | ID server Discord (nếu cấu hình) |
| `DISCORD_AGENT_CHANNEL_ID` | Channel riêng nhận AI notifications (nếu có); nếu bỏ trống, bot dùng cơ chế phát hiện/tạo channel hiện có |
| `DISCORD_AGENT_CHANNEL_NAME` | Tên channel AI, mặc định `ai-notifications` |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Cặp kết nối database bền vững, giữ nguyên để giữ các khóa, thread, grant và job hiện có |
| `AGENT_API_TOKENS` | Giữ cấu hình token cũ đang dùng; không thêm Dashboard key mới vào biến này |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `TELEGRAM_ADMIN_USER_ID` | Chỉ cần nếu có Telegram; giữ nguyên bộ đang hoạt động |
| `GITHUB_TOKEN` | Tùy chọn, cần đúng phạm vi nếu tự cấu hình; không dùng PAT rộng quyền một cách không cần thiết |

Các biến `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT`, giới hạn và worker giữ theo môi trường hiện tại, không đổi một cách tùy tiện. Không cần đưa secret sản xuất vào file `.env.example`. Không có biến bí mật mới phải tạo nếu đã cấu hình đủ; bản sửa chỉ đưa những biến Dashboard hiện có vào template, truyền thêm Owner Secret qua Compose và kiểm tra secret rỗng.

Nếu chưa từng bật Dashboard, cài dependencies tại máy local rồi tạo hash bằng lệnh sau (mật khẩu không hiển thị):

```sh
npm ci
python3 -c 'from getpass import getpass; import sys; sys.stdout.write(getpass("Dashboard owner password: "))' | npm run --silent dashboard:password-hash
```

Chỉ sinh pepper hay Owner Secret mới khi cần thiết:

```sh
openssl rand -hex 32
```

Mỗi secret dùng một giá trị ngẫu nhiên khác nhau. Dán kết quả trực tiếp vào đúng biến trong Render, không chia sẻ giá trị thật trong chat. Rotation phải thực hiện có kế hoạch: thay Owner Secret không mặc định thu hồi toàn bộ OAuth grant đã cấp; đổi pepper vô hiệu hóa Dashboard key cũ và các OAuth grant liên kết do kiểm tra phiên bản pepper.

## 3. GitHub Actions và Render

1. Kiểm tra repo có `RENDER_DEPLOY_HOOK_URL` trong **Settings → Secrets and variables → Actions** (secret của deploy hook Render, không dán vào workflow).
2. Review PR, kiểm tra CI của commit cuối: `npm ci`, `npm run typecheck`, `npm test`, `npm run build`.
3. Chỉ chủ sở hữu hoặc người có quyền mới quyết định merge. Feature branch/PR không được chạy production deploy.
4. Sau merge vào `main`, workflow validation phải xanh mới gọi Render Deploy Hook. HTTP 2xx của hook chỉ xác nhận Render nhận yêu cầu; vào Render **Events/Deploys** kiểm tra deployment thành công và SHA.
5. Khi startup, migration bổ sung `010_oauth_managed_keys.sql` tự chạy. Trước khi merge, lưu bản sao database theo công cụ quản lý của nhà cung cấp; không xóa bảng hoặc volume để xử lý migration lỗi.
6. Nếu Render đang có Auto-Deploy độc lập thì cân nhắc để duy nhất workflow kiểm soát triển khai, tránh deploy khi validation chưa pass. Không thay đổi cấu hình production khi chưa kiểm tra chủ sở hữu.

Docker Compose dùng cho môi trường được cấu hình riêng; kiểm tra biến `OAUTH_OWNER_SECRET` được truyền từ môi trường. Không thử bằng token thật trên database test. Với Render Free, giữ Turso nếu cần lưu trạng thái bền vững.

## 4. Dashboard và kết nối

1. Mở [Dashboard](https://github-discord-notify-bot.onrender.com/dashboard), đăng nhập bằng mật khẩu Dashboard.
2. Chọn **Cấp khóa** → sinh tự động hoặc dùng chế độ phù hợp, nhập tên thread. Copy API key ngay trên trang cấp một lần; receipt có TTL 60 giây, chỉ phiên Dashboard vừa cấp key đọc được. Reload hoặc hết hạn không hiển thị lại key; nếu mất giá trị, xác định key và thu hồi/cấp mới có chủ đích, không thử cấp đi cấp lại.
3. Nếu muốn, bấm **Tạo thread ngay**. Nếu chưa tạo, hệ thống có thể tìm/tạo thread lúc nhận thông báo đầu tiên. Kiểm tra bot có quyền View Channel, Create Public Threads, Send Messages in Threads và Read Message History.
4. **OAuth**: mở custom app trong ChatGPT/Dot, thiết lập MCP URL `https://github-discord-notify-bot.onrender.com/mcp`, phương thức OAuth, kết nối; nhập đúng giá trị `OAUTH_OWNER_SECRET` tại trang phê duyệt. Nếu muốn thread riêng, nhập Dashboard API key vào ô tùy chọn `dashboard_api_key` trên chính trang phê duyệt; nhập Owner Secret riêng. Server xác thực owner trước khi xác thực key, lưu ID phía server thay vì plaintext key. Không đưa API key vào URL. Nếu bỏ trống ô API key, OAuth đi về thread canonical `chatgpt`; không cho OAuth này đổi agent đích.
5. **Bearer trực tiếp**: cấu hình `Authorization: Bearer <DASHBOARD_API_KEY>` trong client được tin cậy, nếu client hỗ trợ custom header. Đây là một phương thức riêng, không phải bước bổ sung bắt buộc trong OAuth.
6. Kiểm tra `list_agents`: với managed identity phải trả về thread đích được cấp; sau đó gọi `send_notification` với nội dung thử nghiệm không nhạy cảm và một idempotency key riêng. Kiểm tra `get_notification_status(jobId)` đến `completed` và xác nhận đúng Discord thread. Không chỉ dựa vào `accepted: true`.
7. Legacy token có prefix (ví dụ `muse:<token>`) cung cấp agent mặc định; token không prefix cần chỉ định agent. Legacy vẫn giữ quyền chọn các agent canonical theo thiết kế cũ; muốn cô lập đích, hãy dùng managed key hoặc OAuth liên kết key.
8. Kết nối OAuth cũ chưa liên kết không tự động chuyển sang khóa mới. Muốn đổi luồng, thực hiện lại quy trình phê duyệt có chọn binding phù hợp. Nếu thu hồi khóa, mọi grant liên kết phải mất hiệu lực; thu hồi OAuth connection riêng trong Dashboard không được thu hồi Dashboard key độc lập. Thay khóa không hồi sinh grant đã liên kết với key đã revoke. Dashboard hiện không có thao tác sửa trực tiếp tên/đích của key; dùng quy trình revoke/cấp key mới rồi kết nối OAuth với key mới nếu cần thay đích. Nếu dữ liệu đích của một key còn hiệu lực thay đổi hợp lệ phía server, request tiếp theo dùng dữ liệu mới. Job đã enqueue có thể hoàn tất theo đích đã ghi nhận; revocation không phải lệnh thu hồi tin nhắn đã gửi. Job cũ không có principal vẫn có thể được worker gửi, nhưng truy vấn status mới không tự suy luận quyền sở hữu nếu thiếu bằng chứng. Retry bằng idempotency key canonical có từ trước migration sẽ trả 409 thay vì tạo tin trùng hoặc trả job ID của người khác; hãy đối chiếu thông báo cũ trước khi gửi lại.

Ví dụ đọc thread với Dashboard key, nhập key bí mật tại máy riêng:

```sh
BASE='https://github-discord-notify-bot.onrender.com'
read -rsp 'Dashboard API key: ' TOKEN; echo
curl -fsS -H "Authorization: Bearer $TOKEN" "$BASE/api/v1/threads"
unset TOKEN
```

Không in biến `TOKEN`, không bật shell tracing, không dùng ví dụ này trong CI log.

## 5. GitHub App nhận sự kiện

Giữ nguyên GitHub App/webhook đã hoạt động. Kiểm tra webhook URL `https://github-discord-notify-bot.onrender.com/webhooks/github`, secret khớp biến môi trường và cài App đúng repository được phép. Các sự kiện GitHub bot tiếp nhận hiện có: push, workflow_run và workflow_job. Xem **Recent deliveries** để đối chiếu HTTP 2xx, sau đó kiểm tra Discord/Telegram theo đăng ký. Rule review PR của Dot là phần automation riêng, không tự được bật chỉ bằng deploy Notify Bot.

## 6. Xác minh và xử lý lỗi

```sh
BASE='https://github-discord-notify-bot.onrender.com'
curl -fsS "$BASE/health"
curl -fsS "$BASE/.well-known/oauth-protected-resource/mcp"
curl -fsS "$BASE/.well-known/oauth-authorization-server"
```

- `secret_mismatch`/403: kiểm tra đúng Owner Secret trên Render và origin; kiểm tra log category, không ghi hoặc đưa secret ra ngoài. Không bỏ qua xác thực.
- Dashboard GET cũ vào `/dashboard/keys` hoặc `/dashboard/keys/:id/thread`: phải quay về Dashboard mà không mutation; POST vẫn cần đăng nhập và CSRF.
- MCP 401: xem credential/expiry/thu hồi; MCP 400: xem JSON-RPC method, content type và protocol version. Không mặc định OpenID Connect discovery 404 là sự cố nếu OAuth discovery hoạt động.
- Nhận `pending`/ `processing`: chờ worker; `failed`: kiểm tra lastError và quyền Discord. Không tạo notification liên tục bằng idempotency key mới để thử lại.
- Với 2 managed key/2 test thread khác nhau, xác minh đích đúng, key A không đọc status job B, revoke key A làm OAuth liên kết A bị từ chối, key B vẫn hoạt động.
- Xác minh GitHub CI → Discord, Telegram (nếu bật), và AI notification độc lập. Chỉ thử một thông báo xác nhận, không spam production.

## 7. Backup / rollback

Nếu lỗi sau deploy, ghi nhận SHA, logs đã che secret, trạng thái migration và bản sao database. Rollback app về release đã biết tốt theo quy trình Render sau khi kiểm tra tương thích schema. Không drop migration, xóa bảng, đổi pepper hay xoay secret để thử nhanh. Nếu schema mới chứa binding OAuth, rollback về code cũ có thể bỏ qua binding/kiểm tra revoke; tạm ngăn OAuth hoặc hạn chế access bằng biện pháp vận hành đã được chủ sở hữu duyệt trước khi rollback. Thông báo, webhook và database phải được kiểm tra sau phục hồi.

## 8. Phạm vi chứng minh

Tài liệu này là hướng dẫn vận hành khi thay đổi được review, merge và deploy. CI xanh hoặc test local không tự chứng minh env, Discord permission và OAuth production đang đúng. Chủ sở hữu phải xác minh deployment và luồng thực tế như các bước trên. Không thay đổi secrets, deploy hay merge tự động chỉ vì tài liệu đã được tạo.
