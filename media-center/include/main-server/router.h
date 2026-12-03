#pragma once
#include <boost/beast/http.hpp>
#include <functional>
#include <unordered_map>
#include <string>
#include <string_view>

namespace http = boost::beast::http;

class URouter {
public:
    using Request = http::request<http::string_body>;
    using Response = http::response<http::string_body>;
    using Handler = std::function<Response(const Request&)>;

    // Проверка запроса до обработчика: непустая строка — отказ 403 с этой причиной
    using CGuard = std::function<std::string(const Request&, std::string_view path)>;

    void add_route(http::verb method, const std::string& path, Handler handler);
    void set_guard(CGuard guard);
    Response route(const Request& req);

private:
    std::unordered_map<std::string, Handler> m_routes;
    CGuard m_guard;
};