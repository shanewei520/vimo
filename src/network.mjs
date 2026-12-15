import dns from 'node:dns';
import net from 'node:net';

const blocked=new net.BlockList();
for(const [address,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]]) blocked.addSubnet(address,prefix,'ipv4');
const globalV6=new net.BlockList();globalV6.addSubnet('2000::',3,'ipv6');
blocked.addSubnet('2001:db8::',32,'ipv6');

export function publicAddress(address) {
  const version=net.isIP(address);
  return version===4?!blocked.check(address,'ipv4'):version===6 && globalV6.check(address,'ipv6')&&!blocked.check(address,'ipv6');
}

export function lookup(host,options,callback) {
  dns.lookup(host,{all:true},(error,entries)=>{
    if(error)return callback(error);
    if(!entries.length || entries.some(x=>!publicAddress(x.address))) return callback(new Error('视频地址解析到了本地或保留网络，已拒绝'));
    if(options?.all)return callback(null,entries);
    callback(null,entries[0].address,entries[0].family);
  });
}
