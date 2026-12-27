do $$
declare minute0 int:=extract(minute from now())::int % 30;
begin
 perform cron.schedule('station-brief-30m',format('%s,%s * * * *',minute0,minute0+30),'select station_ai.enqueue()');
 perform station_ai.enqueue();
end $$;
